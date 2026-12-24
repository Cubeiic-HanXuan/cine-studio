package main

import (
	"crypto/subtle"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/casbin/casbin/v3"
	"github.com/casbin/casbin/v3/model"
	gormadapter "github.com/casbin/gorm-adapter/v3"
	"github.com/gin-gonic/gin"
	jwt "github.com/go-admin-team/go-admin-core/v2/jwtauth"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
)

const userContextKey = "cine.currentUser"

// AuthIdentity is the compact identity embedded in a JWT. Role and status are
// re-checked from SQLite on every request, so disabling a user takes effect
// before the token expires.
type AuthIdentity struct {
	UserID   uint
	Username string
	NickName string
	Email    string
	RoleID   uint
	RoleKey  string
	RoleName string
	IsAdmin  bool
}

type publicUser struct {
	UserID   uint   `json:"userId"`
	Username string `json:"username"`
	NickName string `json:"nickName"`
	Email    string `json:"email"`
	RoleID   uint   `json:"roleId"`
	RoleKey  string `json:"roleKey"`
	RoleName string `json:"roleName"`
	IsAdmin  bool   `json:"admin"`
}

func (u AuthIdentity) Public() publicUser {
	return publicUser{
		UserID: u.UserID, Username: u.Username, NickName: u.NickName, Email: u.Email,
		RoleID: u.RoleID, RoleKey: u.RoleKey, RoleName: u.RoleName, IsAdmin: u.IsAdmin,
	}
}

type loginLimiter struct {
	mu       sync.Mutex
	attempts map[string][]time.Time
}

func newLoginLimiter() *loginLimiter {
	return &loginLimiter{attempts: map[string][]time.Time{}}
}

// Allow records an attempt and reports whether it is within the per-IP budget.
func (l *loginLimiter) Allow(key string) bool {
	now := time.Now()
	cutoff := now.Add(-time.Minute)
	l.mu.Lock()
	defer l.mu.Unlock()
	list := l.attempts[key]
	kept := list[:0]
	for _, at := range list {
		if at.After(cutoff) {
			kept = append(kept, at)
		}
	}
	kept = append(kept, now)
	l.attempts[key] = kept
	return len(kept) <= 10
}

func (l *loginLimiter) Reset(key string) {
	l.mu.Lock()
	delete(l.attempts, key)
	l.mu.Unlock()
}

type AuthService struct {
	cfg       *AppConfig
	db        *gorm.DB
	jwt       *jwt.GinJWTMiddleware
	enforcer  *casbin.Enforcer
	limiter   *loginLimiter
	dummyHash []byte
}

const rbacModelText = `[request_definition]
r = sub, obj, act

[policy_definition]
p = sub, obj, act

[policy_effect]
e = some(where (p.eft == allow))

[matchers]
m = r.sub == p.sub && regexMatch(r.obj, p.obj) && regexMatch(r.act, p.act)
`

func newAuthService(cfg *AppConfig, db *gorm.DB) (*AuthService, error) {
	adapter, err := gormadapter.NewAdapterByDB(db)
	if err != nil {
		return nil, err
	}
	rbacModel, err := model.NewModelFromString(rbacModelText)
	if err != nil {
		return nil, err
	}
	enforcer, err := casbin.NewEnforcer(rbacModel, adapter)
	if err != nil {
		return nil, err
	}
	// go-admin's model uses Casbin policies. editor can perform business
	// operations; sensitive writes are additionally restricted in
	// RequirePermission. viewer is read-only.
	policies := [][]string{
		{"editor", `^/api/.*$`, `^(GET|POST|PUT|PATCH|DELETE)$`},
		{"viewer", `^/api/.*$`, `^(GET|HEAD)$`},
		// Generated assets are served from legacy paths outside /api. All
		// authenticated roles may read them, but only read.
		{"editor", `^/(videos|images|assets)/.*$`, `^(GET|HEAD)$`},
		{"viewer", `^/(videos|images|assets)/.*$`, `^(GET|HEAD)$`},
	}
	for _, policy := range policies {
		if _, err := enforcer.AddPolicy(policy[0], policy[1], policy[2]); err != nil {
			return nil, err
		}
	}

	dummyHash, err := bcrypt.GenerateFromPassword([]byte("cine-dummy-password-for-timing"), bcryptCost)
	if err != nil {
		return nil, err
	}
	service := &AuthService{cfg: cfg, db: db, enforcer: enforcer, limiter: newLoginLimiter(), dummyHash: dummyHash}
	mw, err := jwt.New(&jwt.GinJWTMiddleware{
		Realm:            "cinestudio",
		Key:              []byte(cfg.JWTSecret),
		Timeout:          cfg.SessionTTL,
		MaxRefresh:       0,
		SigningAlgorithm: "HS256",
		PayloadFunc:      payloadFunc,
		IdentityHandler:  identityHandler,
		Authorizator: func(data interface{}, c *gin.Context) bool {
			_, ok := data.(AuthIdentity)
			return ok
		},
		Unauthorized: func(c *gin.Context, code int, message string) {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": message, "code": "UNAUTHORIZED"})
		},
		TokenLookup:   "header: Authorization, cookie: cine_jwt",
		TokenHeadName: "Bearer",
		TimeFunc:      time.Now,
		CookieName:    "cine_jwt",
		SendCookie:    false,
	})
	if err != nil {
		return nil, err
	}
	service.jwt = mw
	return service, nil
}

func payloadFunc(data interface{}) jwt.MapClaims {
	var id AuthIdentity
	switch v := data.(type) {
	case AuthIdentity:
		id = v
	case *AuthIdentity:
		if v != nil {
			id = *v
		}
	}
	return jwt.MapClaims{
		jwt.IdentityKey: id.UserID,
		jwt.RoleIdKey:   id.RoleID,
		jwt.RoleKey:     id.RoleKey,
		jwt.NiceKey:     id.Username,
		"username":      id.Username,
		"admin":         id.IsAdmin,
	}
}

func identityHandler(c *gin.Context) interface{} {
	claims := jwt.ExtractClaims(c)
	userID, _ := claims.Int64(jwt.IdentityKey)
	roleID, _ := claims.Int64(jwt.RoleIdKey)
	roleKey, _ := claims[jwt.RoleKey].(string)
	username, _ := claims["username"].(string)
	admin, _ := claims["admin"].(bool)
	return AuthIdentity{
		UserID: uint(userID), Username: username, RoleID: uint(roleID),
		RoleKey: roleKey, IsAdmin: admin,
	}
}

func (a *AuthService) userFromDB(userID uint) (*AuthIdentity, error) {
	var user SysUser
	if err := a.db.First(&user, userID).Error; err != nil {
		return nil, err
	}
	if user.Status != "2" {
		return nil, errors.New("用户已停用")
	}
	var role SysRole
	if err := a.db.First(&role, user.RoleID).Error; err != nil {
		return nil, err
	}
	if role.Status != "2" {
		return nil, errors.New("角色已停用")
	}
	return &AuthIdentity{
		UserID: user.UserID, Username: user.Username, NickName: user.NickName,
		Email: user.Email, RoleID: role.RoleID, RoleKey: role.RoleKey,
		RoleName: role.RoleName, IsAdmin: role.Admin || role.RoleKey == "admin",
	}, nil
}

func (a *AuthService) localAdmin() (*AuthIdentity, error) {
	var user SysUser
	err := a.db.Joins("JOIN sys_role ON sys_role.role_id = sys_user.role_id").
		Where("sys_role.role_key = ? AND sys_role.status = ? AND sys_user.status = ?", "admin", "2", "2").
		Order("sys_user.user_id ASC").First(&user).Error
	if err != nil {
		return nil, err
	}
	return a.userFromDB(user.UserID)
}

func (a *AuthService) currentUser(c *gin.Context) (*AuthIdentity, bool) {
	if !a.cfg.authRequired() {
		user, err := a.localAdmin()
		if err != nil {
			return nil, false
		}
		return user, true
	}
	claims, err := a.jwt.GetClaimsFromJWT(c)
	if err != nil {
		return nil, false
	}
	if exp, ok := claims.Int64("exp"); !ok || exp <= time.Now().Unix() {
		return nil, false
	}
	userID, ok := claims.Int64(jwt.IdentityKey)
	if !ok || userID <= 0 {
		return nil, false
	}
	user, err := a.userFromDB(uint(userID))
	if err != nil {
		return nil, false
	}
	return user, true
}

func userFromContext(c *gin.Context) (*AuthIdentity, bool) {
	value, ok := c.Get(userContextKey)
	if !ok {
		return nil, false
	}
	user, ok := value.(*AuthIdentity)
	return user, ok && user != nil
}

func (a *AuthService) AuthenticationMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if _, ok := a.AuthenticateRequest(c); !ok {
			return
		}
		c.Next()
	}
}

// AuthenticateRequest validates the session (or resolves the local single-user
// admin) and stores the identity in the Gin context. It writes the 401 response
// itself and returns false when authentication fails.
func (a *AuthService) AuthenticateRequest(c *gin.Context) (*AuthIdentity, bool) {
	user, ok := a.currentUser(c)
	if !ok {
		c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
			"error": "请先登录工作台", "code": "LOGIN_REQUIRED",
		})
		return nil, false
	}
	c.Set(userContextKey, user)
	return user, true
}

func (a *AuthService) RequireAdmin() gin.HandlerFunc {
	return func(c *gin.Context) {
		user, ok := userFromContext(c)
		if !ok {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "请先登录工作台", "code": "LOGIN_REQUIRED"})
			return
		}
		if !user.IsAdmin {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "需要管理员权限", "code": "FORBIDDEN"})
			return
		}
		c.Next()
	}
}

func isAdminOnlyWrite(method, path string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	if path == "/api/settings" || strings.HasPrefix(path, "/api/settings/") {
		return true
	}
	switch path {
	case "/api/backups", "/api/trash/restore", "/api/production/settings":
		return true
	default:
		return false
	}
}

func (a *AuthService) RequirePermission() gin.HandlerFunc {
	return func(c *gin.Context) {
		user, ok := userFromContext(c)
		if !ok {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "请先登录工作台", "code": "LOGIN_REQUIRED"})
			return
		}
		if !a.AuthorizeRequest(c, user) {
			return
		}
		c.Next()
	}
}

// AuthorizeRequest applies the admin-only write guard and Casbin policies. It
// writes the denial response and returns false when the role is not allowed.
func (a *AuthService) AuthorizeRequest(c *gin.Context, user *AuthIdentity) bool {
	if user.IsAdmin {
		return true
	}
	if isAdminOnlyWrite(c.Request.Method, c.Request.URL.Path) {
		c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "该操作需要管理员权限", "code": "FORBIDDEN"})
		return false
	}
	allowed, err := a.enforcer.Enforce(user.RoleKey, c.Request.URL.Path, c.Request.Method)
	if err != nil {
		log.Printf("[auth] casbin enforce error: %v", err)
		c.AbortWithStatusJSON(http.StatusInternalServerError, gin.H{"error": "权限检查失败", "code": "AUTHZ_ERROR"})
		return false
	}
	if !allowed {
		c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "当前角色没有该接口权限", "code": "FORBIDDEN"})
		return false
	}
	return true
}

type loginInput struct {
	Token    string `json:"token"`
	Username string `json:"username"`
	Password string `json:"password"`
}

func constantTimeEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func (a *AuthService) authenticate(input loginInput) (*AuthIdentity, error) {
	if input.Token != "" {
		if a.cfg.AccessToken == "" || !constantTimeEqual(input.Token, a.cfg.AccessToken) {
			return nil, errors.New("访问口令不正确")
		}
		return a.localAdmin()
	}
	username := normalizeUsername(input.Username)
	if username == "" || input.Password == "" {
		return nil, errors.New("请输入用户名和密码")
	}
	var user SysUser
	lookupErr := a.db.Where("username = ?", username).First(&user).Error
	hash := a.dummyHash
	if lookupErr == nil && user.Password != "" {
		hash = []byte(user.Password)
	}
	// Always run bcrypt, including for unknown/disabled users, so response
	// timing does not reveal whether a username exists.
	if err := bcrypt.CompareHashAndPassword(hash, []byte(input.Password)); err != nil {
		return nil, errors.New("用户名或密码不正确")
	}
	if lookupErr != nil || user.Status != "2" {
		return nil, errors.New("用户名或密码不正确")
	}
	return a.userFromDB(user.UserID)
}

func (a *AuthService) setSessionCookie(c *gin.Context, token string, expire time.Time) {
	maxAge := int(time.Until(expire).Seconds())
	if maxAge < 1 {
		maxAge = 1
	}
	http.SetCookie(c.Writer, &http.Cookie{
		Name:     "cine_jwt",
		Value:    token,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   a.cfg.CookieSecure,
		SameSite: http.SameSiteStrictMode,
	})
}

func (a *AuthService) recordLogin(username, ip, userAgent, status, message string) {
	entry := SysLoginLog{
		Username: username, IP: ip, UserAgent: truncate(userAgent, 500),
		Status: status, Message: truncate(message, 240), CreatedAt: time.Now().UTC(),
	}
	if err := a.db.Create(&entry).Error; err != nil {
		log.Printf("[auth] write login log failed: %v", err)
	}
}

func truncate(value string, max int) string {
	if len(value) <= max {
		return value
	}
	return value[:max]
}

// HandleLogin implements both the legacy /api/session POST and go-admin style
// /api/v1/login. It accepts {token} (shared workstation token) or
// {username,password} (go-admin user account).
func (a *AuthService) HandleLogin(c *gin.Context) {
	var input loginInput
	if err := c.ShouldBindJSON(&input); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "登录参数无效", "code": "BAD_REQUEST"})
		return
	}
	ip := c.ClientIP()
	if !a.limiter.Allow(ip) {
		c.JSON(http.StatusTooManyRequests, gin.H{"error": "登录尝试过多，请一分钟后再试", "code": "RATE_LIMITED"})
		return
	}
	identity, err := a.authenticate(input)
	username := strings.TrimSpace(input.Username)
	if username == "" && input.Token != "" {
		username = a.cfg.AdminUser
	}
	if err != nil {
		a.recordLogin(username, ip, c.Request.UserAgent(), "1", err.Error())
		c.JSON(http.StatusUnauthorized, gin.H{"error": err.Error(), "code": "LOGIN_FAILED"})
		return
	}
	a.limiter.Reset(ip)
	token, expire, err := a.jwt.TokenGenerator(*identity)
	if err != nil {
		log.Printf("[auth] token generation failed: %v", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "会话签发失败", "code": "TOKEN_FAILED"})
		return
	}
	a.setSessionCookie(c, token, expire)
	a.recordLogin(identity.Username, ip, c.Request.UserAgent(), "2", "登录成功")
	c.JSON(http.StatusOK, gin.H{
		"code":   200,
		"ok":     true,
		"msg":    "登录成功",
		"token":  token,
		"expire": expire.UTC().Format(time.RFC3339),
		"data": gin.H{
			"token":  token,
			"expire": expire.UTC().Format(time.RFC3339),
			"user":   identity.Public(),
		},
	})
}

func (a *AuthService) HandleSessionInfo(c *gin.Context) {
	if !a.cfg.authRequired() {
		user, err := a.localAdmin()
		if err != nil {
			c.JSON(http.StatusOK, gin.H{"required": false, "authenticated": false, "mode": "local"})
			return
		}
		c.JSON(http.StatusOK, gin.H{
			"required": false, "authenticated": true, "mode": "local", "user": user.Public(),
		})
		return
	}
	user, ok := a.currentUser(c)
	response := gin.H{"required": true, "authenticated": ok, "mode": "go-admin"}
	if ok {
		response["user"] = user.Public()
	}
	c.JSON(http.StatusOK, response)
}

func (a *AuthService) HandleLogout(c *gin.Context) {
	http.SetCookie(c.Writer, &http.Cookie{
		Name: "cine_jwt", Value: "", Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: a.cfg.CookieSecure, SameSite: http.SameSiteStrictMode,
	})
	c.JSON(http.StatusOK, gin.H{"code": 200, "ok": true, "msg": "已退出登录"})
}

func (a *AuthService) AuditMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		user, _ := userFromContext(c)
		a.RecordOperation(c, user, start)
	}
}

// RecordOperation persists an audit row for mutating requests. It deliberately
// stores no request bodies, query strings or headers, so API keys and prompts
// never enter the audit table.
func (a *AuthService) RecordOperation(c *gin.Context, user *AuthIdentity, start time.Time) {
	method := c.Request.Method
	if method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions {
		return
	}
	if c.Request.URL.Path == "/api/session" || c.Request.URL.Path == "/api/v1/login" {
		return
	}
	entry := SysOperationLog{
		Method: method, Path: truncate(c.Request.URL.Path, 500),
		StatusCode: c.Writer.Status(), DurationMs: time.Since(start).Milliseconds(),
		IP: c.ClientIP(), CreatedAt: time.Now().UTC(),
		Message: http.StatusText(c.Writer.Status()),
	}
	if user != nil {
		entry.UserID = user.UserID
		entry.Username = user.Username
		entry.RoleKey = user.RoleKey
	}
	if err := a.db.Create(&entry).Error; err != nil {
		log.Printf("[audit] write operation log failed: %v", err)
	}
}

func (a *AuthService) permissionForRole(roleKey string) []string {
	// The admin role is checked by RequirePermission directly; this helper is
	// used by /api/v1/getInfo to expose go-admin style permission hints.
	if roleKey == "admin" {
		return []string{"*:*:*"}
	}
	if roleKey == "editor" {
		return []string{"cine:*:read", "cine:*:write"}
	}
	return []string{"cine:*:read"}
}
