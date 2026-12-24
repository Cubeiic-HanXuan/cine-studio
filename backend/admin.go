package main

import (
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"golang.org/x/crypto/bcrypt"
)

var usernamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{2,63}$`)

type userView struct {
	UserID    uint   `json:"userId"`
	Username  string `json:"username"`
	NickName  string `json:"nickName"`
	Email     string `json:"email"`
	RoleID    uint   `json:"roleId"`
	RoleKey   string `json:"roleKey"`
	RoleName  string `json:"roleName"`
	Status    string `json:"status"`
	Remark    string `json:"remark"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type createUserInput struct {
	Username string `json:"username"`
	Password string `json:"password"`
	NickName string `json:"nickName"`
	Email    string `json:"email"`
	RoleKey  string `json:"roleKey"`
	Status   string `json:"status"`
	Remark   string `json:"remark"`
}

type updateUserInput struct {
	Password *string `json:"password"`
	NickName *string `json:"nickName"`
	Email    *string `json:"email"`
	RoleKey  *string `json:"roleKey"`
	Status   *string `json:"status"`
	Remark   *string `json:"remark"`
}

func adminOK(c *gin.Context, data any) {
	c.JSON(http.StatusOK, gin.H{"code": 200, "msg": "success", "data": data})
}

func adminError(c *gin.Context, status int, message string) {
	c.JSON(status, gin.H{"code": status, "msg": message, "error": message})
}

func (a *AuthService) viewForUser(user SysUser) userView {
	var role SysRole
	_ = a.db.First(&role, user.RoleID).Error
	return userView{
		UserID: user.UserID, Username: user.Username, NickName: user.NickName,
		Email: user.Email, RoleID: user.RoleID, RoleKey: role.RoleKey,
		RoleName: role.RoleName, Status: user.Status, Remark: user.Remark,
		CreatedAt: user.CreatedAt.UTC().Format("2006-01-02T15:04:05Z07:00"),
		UpdatedAt: user.UpdatedAt.UTC().Format("2006-01-02T15:04:05Z07:00"),
	}
}

func (a *AuthService) HandleGetInfo(c *gin.Context) {
	user, ok := userFromContext(c)
	if !ok {
		adminError(c, http.StatusUnauthorized, "请先登录")
		return
	}
	adminOK(c, gin.H{
		"user": gin.H{
			"userId": user.UserID, "username": user.Username, "nickName": user.NickName,
			"email": user.Email, "avatar": "", "roleId": user.RoleID,
			"roleKey": user.RoleKey, "roleName": user.RoleName,
			"roles": []string{user.RoleKey}, "admin": user.IsAdmin,
		},
		"roles":       []string{user.RoleKey},
		"permissions": a.permissionForRole(user.RoleKey),
	})
}

func (a *AuthService) HandleListUsers(c *gin.Context) {
	page := parsePositiveInt(c.DefaultQuery("page", "1"), 1, 1, 100000)
	pageSize := parsePositiveInt(c.DefaultQuery("pageSize", "50"), 50, 1, 200)
	search := strings.TrimSpace(c.Query("search"))
	query := a.db.Model(&SysUser{})
	if search != "" {
		like := "%" + search + "%"
		query = query.Where("username LIKE ? OR nick_name LIKE ? OR email LIKE ?", like, like, like)
	}
	var total int64
	if err := query.Count(&total).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "用户列表读取失败")
		return
	}
	var users []SysUser
	if err := query.Order("user_id ASC").Offset((page - 1) * pageSize).Limit(pageSize).Find(&users).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "用户列表读取失败")
		return
	}
	list := make([]userView, 0, len(users))
	for _, user := range users {
		list = append(list, a.viewForUser(user))
	}
	adminOK(c, gin.H{"list": list, "count": total, "page": page, "pageSize": pageSize})
}

func validatePassword(password string) error {
	if len(password) < 10 || len(password) > 128 {
		return errors.New("密码长度须为 10–128 个字符")
	}
	return nil
}

func normalizeRoleKey(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "viewer"
	}
	return value
}

func normalizeStatus(value string) string {
	if value == "" {
		return "2"
	}
	return value
}

func (a *AuthService) HandleCreateUser(c *gin.Context) {
	var input createUserInput
	if err := c.ShouldBindJSON(&input); err != nil {
		adminError(c, http.StatusBadRequest, "用户参数无效")
		return
	}
	username := normalizeUsername(input.Username)
	if !usernamePattern.MatchString(username) {
		adminError(c, http.StatusBadRequest, "用户名须为 3–64 位小写字母、数字、点、下划线或连字符")
		return
	}
	if err := validatePassword(input.Password); err != nil {
		adminError(c, http.StatusBadRequest, err.Error())
		return
	}
	roleKey := normalizeRoleKey(input.RoleKey)
	role, err := roleByKey(a.db, roleKey)
	if err != nil {
		adminError(c, http.StatusBadRequest, "角色不存在或已停用")
		return
	}
	status := normalizeStatus(input.Status)
	if status != "1" && status != "2" {
		adminError(c, http.StatusBadRequest, "用户状态只能是 1（停用）或 2（正常）")
		return
	}
	var existing int64
	a.db.Unscoped().Model(&SysUser{}).Where("username = ?", username).Count(&existing)
	if existing > 0 {
		adminError(c, http.StatusConflict, "用户名已存在")
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(input.Password), bcryptCost)
	if err != nil {
		adminError(c, http.StatusInternalServerError, "密码处理失败")
		return
	}
	user := SysUser{
		Username: username, Password: string(hash), NickName: strings.TrimSpace(input.NickName),
		Email: strings.TrimSpace(input.Email), RoleID: role.RoleID, Status: status,
		Remark: strings.TrimSpace(input.Remark),
	}
	if user.NickName == "" {
		user.NickName = username
	}
	if err := a.db.Create(&user).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "用户创建失败")
		return
	}
	adminOK(c, a.viewForUser(user))
}

func (a *AuthService) countOtherActiveAdmins(excludeUserID uint) int64 {
	var count int64
	a.db.Model(&SysUser{}).
		Joins("JOIN sys_role ON sys_role.role_id = sys_user.role_id").
		Where("sys_role.role_key = ? AND sys_role.admin = ? AND sys_user.status = ? AND sys_user.user_id <> ?", "admin", true, "2", excludeUserID).
		Count(&count)
	return count
}

func (a *AuthService) targetUser(c *gin.Context) (*SysUser, error) {
	id, err := strconv.ParseUint(c.Param("id"), 10, 64)
	if err != nil || id == 0 {
		return nil, errors.New("用户 ID 无效")
	}
	var user SysUser
	if err := a.db.First(&user, uint(id)).Error; err != nil {
		return nil, errors.New("用户不存在")
	}
	return &user, nil
}

func (a *AuthService) HandleUpdateUser(c *gin.Context) {
	user, err := a.targetUser(c)
	if err != nil {
		adminError(c, http.StatusNotFound, err.Error())
		return
	}
	var input updateUserInput
	if err := c.ShouldBindJSON(&input); err != nil {
		adminError(c, http.StatusBadRequest, "用户参数无效")
		return
	}
	updates := map[string]any{}
	if input.NickName != nil {
		updates["nick_name"] = strings.TrimSpace(*input.NickName)
	}
	if input.Email != nil {
		updates["email"] = strings.TrimSpace(*input.Email)
	}
	if input.Remark != nil {
		updates["remark"] = strings.TrimSpace(*input.Remark)
	}
	newRoleKey := ""
	if input.RoleKey != nil {
		newRoleKey = normalizeRoleKey(*input.RoleKey)
		role, err := roleByKey(a.db, newRoleKey)
		if err != nil {
			adminError(c, http.StatusBadRequest, "角色不存在或已停用")
			return
		}
		updates["role_id"] = role.RoleID
	}
	if input.Status != nil {
		if *input.Status != "1" && *input.Status != "2" {
			adminError(c, http.StatusBadRequest, "用户状态只能是 1（停用）或 2（正常）")
			return
		}
		updates["status"] = *input.Status
	}
	if input.Password != nil && *input.Password != "" {
		if err := validatePassword(*input.Password); err != nil {
			adminError(c, http.StatusBadRequest, err.Error())
			return
		}
		hash, err := bcrypt.GenerateFromPassword([]byte(*input.Password), bcryptCost)
		if err != nil {
			adminError(c, http.StatusInternalServerError, "密码处理失败")
			return
		}
		updates["password"] = string(hash)
	}
	if len(updates) == 0 {
		adminError(c, http.StatusBadRequest, "没有可更新的字段")
		return
	}
	oldRole, _ := roleByKey(a.db, "admin")
	isTargetAdmin := oldRole != nil && user.RoleID == oldRole.RoleID
	willRemainActiveAdmin := isTargetAdmin
	if input.RoleKey != nil && newRoleKey != "admin" {
		willRemainActiveAdmin = false
	}
	if input.Status != nil && *input.Status != "2" {
		willRemainActiveAdmin = false
	}
	if isTargetAdmin && !willRemainActiveAdmin && a.countOtherActiveAdmins(user.UserID) == 0 {
		adminError(c, http.StatusConflict, "不能停用、降级或删除最后一个管理员")
		return
	}
	if err := a.db.Model(user).Updates(updates).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "用户更新失败")
		return
	}
	if err := a.db.First(user, user.UserID).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "用户更新后读取失败")
		return
	}
	adminOK(c, a.viewForUser(*user))
}

func (a *AuthService) HandleDeleteUser(c *gin.Context) {
	user, err := a.targetUser(c)
	if err != nil {
		adminError(c, http.StatusNotFound, err.Error())
		return
	}
	current, _ := userFromContext(c)
	if current != nil && current.UserID == user.UserID {
		adminError(c, http.StatusConflict, "不能删除当前登录用户")
		return
	}
	adminRole, _ := roleByKey(a.db, "admin")
	if adminRole != nil && user.RoleID == adminRole.RoleID && a.countOtherActiveAdmins(user.UserID) == 0 {
		adminError(c, http.StatusConflict, "不能删除最后一个管理员")
		return
	}
	if err := a.db.Delete(user).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "用户删除失败")
		return
	}
	adminOK(c, gin.H{"userId": user.UserID})
}

func (a *AuthService) HandleListRoles(c *gin.Context) {
	var roles []SysRole
	if err := a.db.Order("role_sort ASC").Find(&roles).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "角色列表读取失败")
		return
	}
	list := make([]gin.H, 0, len(roles))
	for _, role := range roles {
		list = append(list, gin.H{
			"roleId": role.RoleID, "roleName": role.RoleName, "roleKey": role.RoleKey,
			"status": role.Status, "roleSort": role.RoleSort, "admin": role.Admin,
			"remark": role.Remark, "permissions": a.permissionForRole(role.RoleKey),
		})
	}
	adminOK(c, gin.H{"list": list})
}

func parsePositiveInt(raw string, fallback, min, max int) int {
	value, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	if value < min {
		return min
	}
	if value > max {
		return max
	}
	return value
}

func (a *AuthService) HandleOperationLogs(c *gin.Context) {
	limit := parsePositiveInt(c.DefaultQuery("limit", "100"), 100, 1, 500)
	query := a.db.Model(&SysOperationLog{})
	if username := strings.TrimSpace(c.Query("username")); username != "" {
		query = query.Where("username = ?", username)
	}
	var list []SysOperationLog
	if err := query.Order("id DESC").Limit(limit).Find(&list).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "操作日志读取失败")
		return
	}
	adminOK(c, gin.H{"list": list, "count": len(list)})
}

func (a *AuthService) HandleLoginLogs(c *gin.Context) {
	limit := parsePositiveInt(c.DefaultQuery("limit", "100"), 100, 1, 500)
	query := a.db.Model(&SysLoginLog{})
	if username := strings.TrimSpace(c.Query("username")); username != "" {
		query = query.Where("username = ?", username)
	}
	var list []SysLoginLog
	if err := query.Order("id DESC").Limit(limit).Find(&list).Error; err != nil {
		adminError(c, http.StatusInternalServerError, "登录日志读取失败")
		return
	}
	adminOK(c, gin.H{"list": list, "count": len(list)})
}

func (a *AuthService) HandleConfigStatus(c *gin.Context, store *ConfigStore) {
	status, err := store.Status()
	if err != nil {
		adminError(c, http.StatusInternalServerError, "配置状态读取失败")
		return
	}
	adminOK(c, status)
}
