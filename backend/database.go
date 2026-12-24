package main

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/glebarez/sqlite"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

const bcryptCost = 12

func openDatabase(path string) (*gorm.DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	u := &url.URL{Scheme: "file", Path: filepath.ToSlash(path)}
	u.RawQuery = "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=foreign_keys(1)"
	db, err := gorm.Open(sqlite.Open(u.String()), &gorm.Config{
		Logger:                                   logger.Default.LogMode(logger.Silent),
		DisableForeignKeyConstraintWhenMigrating: true,
		NowFunc: func() time.Time {
			return time.Now().UTC()
		},
	})
	if err != nil {
		return nil, fmt.Errorf("打开 SQLite 失败: %w", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		return nil, err
	}
	// One connection serializes the control-plane's own writes. The Node engine
	// has its own connection with a 5s busy timeout, so both can share the file.
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	if err := db.AutoMigrate(
		&SysUser{}, &SysRole{}, &SysAPI{}, &CasbinRule{},
		&SysLoginLog{}, &SysOperationLog{}, &CineRuntimeConfig{},
	); err != nil {
		return nil, fmt.Errorf("迁移 go-admin 表失败: %w", err)
	}
	return db, nil
}

func seedBaseData(db *gorm.DB, cfg *AppConfig) error {
	roles := []SysRole{
		{RoleKey: "admin", RoleName: "管理员", Status: "2", RoleSort: 1, Admin: true, Remark: "全部权限"},
		{RoleKey: "editor", RoleName: "编辑", Status: "2", RoleSort: 2, Remark: "业务读写，不能修改安全设置或备份"},
		{RoleKey: "viewer", RoleName: "只读", Status: "2", RoleSort: 3, Remark: "仅允许读取"},
	}
	for _, role := range roles {
		var existing SysRole
		if err := db.Where("role_key = ?", role.RoleKey).First(&existing).Error; err == nil {
			continue
		}
		if err := db.Create(&role).Error; err != nil {
			return err
		}
	}

	var adminRole SysRole
	if err := db.Where("role_key = ?", "admin").First(&adminRole).Error; err != nil {
		return err
	}
	var admin SysUser
	err := db.Unscoped().Where("username = ?", cfg.AdminUser).First(&admin).Error
	if err == gorm.ErrRecordNotFound {
		password := cfg.AdminPass
		generated := false
		if password == "" {
			password, err = randomPassword(20)
			if err != nil {
				return err
			}
			generated = true
		}
		if len(password) < 8 {
			return fmt.Errorf("CINE_ADMIN_PASSWORD 至少需要 8 个字符")
		}
		hash, err := bcrypt.GenerateFromPassword([]byte(password), bcryptCost)
		if err != nil {
			return err
		}
		admin = SysUser{
			Username: cfg.AdminUser,
			Password: string(hash),
			NickName: "工作台管理员",
			RoleID:   adminRole.RoleID,
			Status:   "2",
			Remark:   "首次启动自动创建",
		}
		if err := db.Create(&admin).Error; err != nil {
			return err
		}
		if generated {
			path := filepath.Join(cfg.DataDir, ".initial-admin-password")
			if err := os.WriteFile(path, []byte(password+"\n"), 0o600); err != nil {
				return fmt.Errorf("管理员已创建，但初始密码文件写入失败: %w", err)
			}
		}
	} else if err != nil {
		return err
	}

	// API catalog is descriptive only; actual authorization is enforced by
	// Casbin policies below. It follows go-admin's sys_api convention.
	apis := []SysAPI{
		{Method: "POST", Path: "/api/v1/login", Group: "auth", Description: "登录并获取 JWT"},
		{Method: "POST", Path: "/api/v1/logout", Group: "auth", Description: "退出登录"},
		{Method: "GET", Path: "/api/v1/getInfo", Group: "auth", Description: "当前用户信息"},
		{Method: "GET", Path: "/api/v1/sys-user", Group: "user", Description: "用户列表"},
		{Method: "POST", Path: "/api/v1/sys-user", Group: "user", Description: "创建用户"},
		{Method: "PUT", Path: "/api/v1/sys-user/:id", Group: "user", Description: "修改用户"},
		{Method: "DELETE", Path: "/api/v1/sys-user/:id", Group: "user", Description: "删除用户"},
		{Method: "GET", Path: "/api/v1/sys-role", Group: "role", Description: "角色列表"},
		{Method: "GET", Path: "/api/v1/sys-operation-log", Group: "audit", Description: "操作审计日志"},
		{Method: "GET", Path: "/api/v1/sys-login-log", Group: "audit", Description: "登录审计日志"},
		{Method: "GET", Path: "/api/v1/config-status", Group: "config", Description: "加密配置状态（不含密钥）"},
		{Method: "GET", Path: "/api/state", Group: "cine", Description: "读取领域状态"},
		{Method: "POST", Path: "/api/state/:collection", Group: "cine", Description: "增量写入领域状态"},
		{Method: "GET", Path: "/api/settings", Group: "settings", Description: "读取厂商设置（密钥掩码）"},
		{Method: "POST", Path: "/api/settings", Group: "settings", Description: "修改厂商设置（仅管理员）"},
		{Method: "POST", Path: "/api/settings/custom-models", Group: "settings", Description: "新增自定义模型（仅管理员）"},
		{Method: "GET", Path: "/api/models", Group: "settings", Description: "读取模型能力"},
		{Method: "POST", Path: "/api/videos", Group: "generation", Description: "提交视频生成"},
		{Method: "POST", Path: "/api/images", Group: "generation", Description: "提交图片生成"},
		{Method: "POST", Path: "/api/assets/upload", Group: "media", Description: "上传素材"},
	}
	for _, api := range apis {
		var count int64
		db.Model(&SysAPI{}).Where("method = ? AND path = ?", api.Method, api.Path).Count(&count)
		if count == 0 {
			if err := db.Create(&api).Error; err != nil {
				return err
			}
		}
	}
	return nil
}

func roleByKey(db *gorm.DB, key string) (*SysRole, error) {
	var role SysRole
	if err := db.Where("role_key = ? AND status = ?", key, "2").First(&role).Error; err != nil {
		return nil, err
	}
	return &role, nil
}

func randomPassword(length int) (string, error) {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
	buf := make([]byte, length)
	randBuf := make([]byte, length)
	if _, err := randRead(randBuf); err != nil {
		return "", err
	}
	for i := range buf {
		buf[i] = alphabet[int(randBuf[i])%len(alphabet)]
	}
	return string(buf), nil
}

func normalizeUsername(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}
