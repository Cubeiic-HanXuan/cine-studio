package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

type Server struct {
	cfg         *AppConfig
	db          *gorm.DB
	auth        *AuthService
	configStore *ConfigStore
	worker      *WorkerManager
	engine      *gin.Engine
	proxy       *httputil.ReverseProxy
	ready       atomic.Bool
}

func newServer(cfg *AppConfig, db *gorm.DB, auth *AuthService, store *ConfigStore, worker *WorkerManager) (*Server, error) {
	target, err := url.Parse(cfg.WorkerURL)
	if err != nil || target.Scheme != "http" || target.Host == "" {
		return nil, fmt.Errorf("worker URL 无效: %s", cfg.WorkerURL)
	}
	gin.SetMode(gin.ReleaseMode)
	engine := gin.New()
	engine.Use(gin.Logger(), gin.Recovery())
	if strings.EqualFold(os.Getenv("CINE_TRUST_PROXY"), "loopback") {
		_ = engine.SetTrustedProxies([]string{"127.0.0.1", "::1"})
	} else {
		_ = engine.SetTrustedProxies(nil)
	}

	s := &Server{cfg: cfg, db: db, auth: auth, configStore: store, worker: worker, engine: engine}
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.FlushInterval = 100 * time.Millisecond
	// NewSingleHostReverseProxy installs a Director; Go's ReverseProxy requires
	// exactly one of Director/Rewrite, so clear it before installing Rewrite.
	proxy.Director = nil
	proxy.Rewrite = func(pr *httputil.ProxyRequest) {
		pr.SetURL(target)
		pr.Out.Host = target.Host
		// The gateway has already authenticated and validated Host/Origin.
		// Never leak the browser session to the internal worker, and replace
		// any client-supplied worker header with the real per-process token.
		pr.Out.Header.Del("Cookie")
		pr.Out.Header.Del("Authorization")
		pr.Out.Header.Del("Origin")
		pr.Out.Header.Del("Sec-Fetch-Site")
		pr.Out.Header.Del("X-Forwarded-Host")
		pr.Out.Header.Del("X-Forwarded-Proto")
		pr.Out.Header.Set("X-Cine-Worker-Token", cfg.WorkerToken)
	}
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		log.Printf("[proxy] worker unavailable: %v", err)
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"error":"媒体引擎暂不可用，请稍后重试","code":"WORKER_UNAVAILABLE"}`))
	}
	s.proxy = proxy
	s.registerRoutes()
	return s, nil
}

func (s *Server) registerRoutes() {
	e := s.engine
	e.Use(s.securityHeaders())
	e.Use(s.hostGuard())
	e.Use(s.originGuard())
	// All business /api/* routes are proxied to the trusted Node engine. The
	// go-admin control-plane routes (/api/session and /api/v1/*) are handled
	// locally and skip this interceptor.
	// Generated media is written by the Node engine to directories outside
	// public/ and is referenced in stored records as /videos/*, /images/* and
	// /assets/*. The gateway must forward those legacy URLs too, or old
	// recordings and images 404 even though their files still exist.
	e.Use(func(c *gin.Context) {
		p := c.Request.URL.Path
		if (strings.HasPrefix(p, "/api/") && !s.isControlPlanePath(p)) ||
			isMediaAssetPath(p) {
			s.serveBusinessAPI(c)
			c.Abort()
			return
		}
		c.Next()
	})

	e.GET("/healthz", func(c *gin.Context) {
		if !s.ready.Load() {
			c.JSON(http.StatusServiceUnavailable, gin.H{
				"ok": false, "service": "cine-go-admin", "status": "starting",
			})
			return
		}
		c.JSON(http.StatusOK, gin.H{
			"ok": true, "service": "cine-go-admin", "authRequired": s.cfg.authRequired(),
			"worker": "configured",
		})
	})

	internal := e.Group("/internal/worker")
	internal.Use(workerTokenMiddleware(s.cfg.WorkerToken))
	internal.GET("/config", s.handleGetWorkerConfig)
	internal.PUT("/config", s.handlePutWorkerConfig)

	e.GET("/api/session", s.auth.HandleSessionInfo)
	e.POST("/api/session", s.auth.HandleLogin)
	e.POST("/api/v1/login", s.auth.HandleLogin)

	protected := e.Group("/api/v1")
	protected.Use(s.auth.AuthenticationMiddleware(), s.auth.AuditMiddleware())
	protected.POST("/logout", s.auth.HandleLogout)
	protected.GET("/getInfo", s.auth.HandleGetInfo)

	admin := protected.Group("")
	admin.Use(s.auth.RequireAdmin())
	admin.GET("/sys-user", s.auth.HandleListUsers)
	admin.POST("/sys-user", s.auth.HandleCreateUser)
	admin.PUT("/sys-user/:id", s.auth.HandleUpdateUser)
	admin.DELETE("/sys-user/:id", s.auth.HandleDeleteUser)
	admin.GET("/sys-role", s.auth.HandleListRoles)
	admin.GET("/sys-operation-log", s.auth.HandleOperationLogs)
	admin.GET("/sys-login-log", s.auth.HandleLoginLogs)
	admin.GET("/config-status", func(c *gin.Context) {
		s.auth.HandleConfigStatus(c, s.configStore)
	})

	e.NoRoute(s.staticOrNotFound())
}

func (s *Server) isControlPlanePath(p string) bool {
	return p == "/api/session" || p == "/api/v1" || strings.HasPrefix(p, "/api/v1/")
}

// isMediaAssetPath matches the local media URL prefixes emitted by the Node
// media engine (see publicAsset/MediaStore.roots). These files live next to
// the SQLite database rather than under public/, so they must be proxied to
// the worker instead of being looked up by the static file handler.
func isMediaAssetPath(p string) bool {
	return strings.HasPrefix(p, "/videos/") ||
		strings.HasPrefix(p, "/images/") ||
		strings.HasPrefix(p, "/assets/")
}

func (s *Server) serveBusinessAPI(c *gin.Context) {
	start := time.Now()
	user, ok := s.auth.AuthenticateRequest(c)
	if !ok {
		return
	}
	if !s.auth.AuthorizeRequest(c, user) {
		return
	}
	s.proxy.ServeHTTP(c.Writer, c.Request)
	s.auth.RecordOperation(c, user, start)
}

func (s *Server) securityHeaders() gin.HandlerFunc {
	return func(c *gin.Context) {
		h := c.Writer.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https: data: blob:; media-src 'self' https: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		if strings.HasPrefix(c.Request.URL.Path, "/api/") || strings.HasPrefix(c.Request.URL.Path, "/internal/") {
			h.Set("Cache-Control", "no-store")
		}
		if strings.HasPrefix(s.cfg.PublicOrigin, "https://") {
			h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}
		c.Next()
	}
}

func (s *Server) allowedHosts() []string {
	raw := strings.TrimSpace(os.Getenv("CINE_ALLOWED_HOSTS"))
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if value := strings.ToLower(strings.TrimSpace(part)); value != "" {
			out = append(out, value)
		}
	}
	return out
}

func (s *Server) hostGuard() gin.HandlerFunc {
	allowed := s.allowedHosts()
	loopback := isLoopbackHost(s.cfg.Host)
	return func(c *gin.Context) {
		host := strings.ToLower(strings.TrimSpace(c.Request.Host))
		if len(allowed) > 0 {
			for _, candidate := range allowed {
				if host == candidate {
					c.Next()
					return
				}
			}
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "不允许的 Host", "code": "HOST_REJECTED"})
			return
		}
		if loopback {
			hostname, port, err := net.SplitHostPort(host)
			if err != nil {
				hostname = strings.Trim(host, "[]")
				port = ""
			}
			hostname = strings.Trim(hostname, "[]")
			portOK := port == "" || port == fmt.Sprintf("%d", s.cfg.Port)
			if !isLoopbackHost(hostname) || !portOK {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "不允许的 Host", "code": "HOST_REJECTED"})
				return
			}
		}
		c.Next()
	}
}

func (s *Server) originGuard() gin.HandlerFunc {
	return func(c *gin.Context) {
		switch c.Request.Method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
			c.Next()
			return
		}
		if strings.EqualFold(c.GetHeader("Sec-Fetch-Site"), "cross-site") {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "不允许跨站请求", "code": "CROSS_SITE_REJECTED"})
			return
		}
		origin := strings.TrimSpace(c.GetHeader("Origin"))
		if origin != "" {
			expected := s.cfg.PublicOrigin
			if expected == "" {
				scheme := "http"
				if c.Request.TLS != nil {
					scheme = "https"
				} else if strings.EqualFold(os.Getenv("CINE_TRUST_PROXY"), "loopback") && remoteIsLoopback(c) {
					if proto := c.GetHeader("X-Forwarded-Proto"); proto == "https" || proto == "http" {
						scheme = proto
					}
				}
				expected = scheme + "://" + c.Request.Host
			}
			if !strings.EqualFold(origin, expected) {
				c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": "不允许跨站请求", "code": "ORIGIN_REJECTED"})
				return
			}
		}
		c.Next()
	}
}

func remoteIsLoopback(c *gin.Context) bool {
	host, _, err := net.SplitHostPort(c.Request.RemoteAddr)
	if err != nil {
		host = c.Request.RemoteAddr
	}
	return isLoopbackHost(host)
}

func (s *Server) handleGetWorkerConfig(c *gin.Context) {
	cfg, err := s.configStore.Load()
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "配置读取失败", "code": "CONFIG_READ_FAILED"})
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, cfg)
}

func (s *Server) handlePutWorkerConfig(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 4<<20)
	var cfg map[string]any
	decoder := json.NewDecoder(c.Request.Body)
	if err := decoder.Decode(&cfg); err != nil || cfg == nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "配置不是有效 JSON 对象", "code": "BAD_CONFIG"})
		return
	}
	version, err := s.configStore.Save(cfg, 0)
	if err != nil {
		log.Printf("[config] worker config save failed: %v", err)
		c.JSON(http.StatusInternalServerError, gin.H{"error": "配置持久化失败", "code": "CONFIG_SAVE_FAILED"})
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true, "version": version})
}

func (s *Server) staticOrNotFound() gin.HandlerFunc {
	publicDir, err := filepath.Abs(s.cfg.PublicDir)
	if err != nil {
		publicDir = s.cfg.PublicDir
	}
	fs := http.Dir(publicDir)
	return func(c *gin.Context) {
		p := c.Request.URL.Path
		if strings.HasPrefix(p, "/api/") || p == "/api" || strings.HasPrefix(p, "/internal/") {
			c.JSON(http.StatusNotFound, gin.H{"error": "接口不存在", "code": "NOT_FOUND"})
			return
		}
		if c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead {
			c.JSON(http.StatusMethodNotAllowed, gin.H{"error": "方法不允许", "code": "METHOD_NOT_ALLOWED"})
			return
		}
		clean := path.Clean("/" + p)
		if clean == "/" {
			clean = "/index.html"
		}
		file, err := fs.Open(clean)
		if err != nil {
			c.Status(http.StatusNotFound)
			return
		}
		defer file.Close()
		stat, err := file.Stat()
		if err != nil || stat.IsDir() {
			c.Status(http.StatusNotFound)
			return
		}
		c.Header("Cache-Control", "no-cache")
		http.ServeContent(c.Writer, c.Request, stat.Name(), stat.ModTime(), file.(io.ReadSeeker))
	}
}
