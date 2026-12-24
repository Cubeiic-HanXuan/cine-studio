package main

import (
	"time"

	"gorm.io/gorm"
)

// The sys_* / casbin_rule tables follow go-admin's naming and field conventions.
// CineStudio's existing entities/revisions/jobs/meta tables are intentionally
// left untouched: the Node engine owns their versioned document transactions.

type SysUser struct {
	UserID    uint           `gorm:"primaryKey;autoIncrement;column:user_id" json:"userId"`
	Username  string         `gorm:"size:64;not null;uniqueIndex" json:"username"`
	Password  string         `gorm:"size:255;not null" json:"-"`
	NickName  string         `gorm:"size:128" json:"nickName"`
	Email     string         `gorm:"size:128" json:"email"`
	RoleID    uint           `gorm:"column:role_id;not null;index" json:"roleId"`
	Status    string         `gorm:"size:4;not null;default:'2'" json:"status"`
	Remark    string         `gorm:"size:255" json:"remark"`
	CreatedAt time.Time      `json:"createdAt"`
	UpdatedAt time.Time      `json:"updatedAt"`
	DeletedAt gorm.DeletedAt `gorm:"index" json:"-"`
}

func (SysUser) TableName() string { return "sys_user" }

type SysRole struct {
	RoleID    uint      `gorm:"primaryKey;autoIncrement;column:role_id" json:"roleId"`
	RoleName  string    `gorm:"size:128;not null" json:"roleName"`
	RoleKey   string    `gorm:"size:64;not null;uniqueIndex" json:"roleKey"`
	Status    string    `gorm:"size:4;not null;default:'2'" json:"status"`
	RoleSort  int       `json:"roleSort"`
	Admin     bool      `gorm:"column:admin;not null;default:false" json:"admin"`
	Remark    string    `gorm:"size:255" json:"remark"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func (SysRole) TableName() string { return "sys_role" }

type SysAPI struct {
	ID          uint      `gorm:"primaryKey;autoIncrement" json:"id"`
	Method      string    `gorm:"size:16;not null;uniqueIndex:idx_sys_api_method_path" json:"method"`
	Path        string    `gorm:"size:255;not null;uniqueIndex:idx_sys_api_method_path" json:"path"`
	Group       string    `gorm:"size:64" json:"group"`
	Description string    `gorm:"size:255" json:"description"`
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

func (SysAPI) TableName() string { return "sys_api" }

// CasbinRule mirrors the table used by casbin/gorm-adapter.
type CasbinRule struct {
	ID    uint   `gorm:"primaryKey;autoIncrement"`
	Ptype string `gorm:"size:8"`
	V0    string `gorm:"size:255"`
	V1    string `gorm:"size:255"`
	V2    string `gorm:"size:255"`
	V3    string `gorm:"size:255"`
	V4    string `gorm:"size:255"`
	V5    string `gorm:"size:255"`
}

func (CasbinRule) TableName() string { return "casbin_rule" }

type SysLoginLog struct {
	ID        uint      `gorm:"primaryKey;autoIncrement" json:"id"`
	Username  string    `gorm:"size:64;index" json:"username"`
	IP        string    `gorm:"size:64" json:"ip"`
	UserAgent string    `gorm:"size:512" json:"userAgent"`
	Status    string    `gorm:"size:8" json:"status"` // 1=failure, 2=success
	Message   string    `gorm:"size:255" json:"message"`
	CreatedAt time.Time `gorm:"index" json:"createdAt"`
}

func (SysLoginLog) TableName() string { return "sys_login_log" }

type SysOperationLog struct {
	ID         uint      `gorm:"primaryKey;autoIncrement" json:"id"`
	UserID     uint      `gorm:"index" json:"userId"`
	Username   string    `gorm:"size:64;index" json:"username"`
	RoleKey    string    `gorm:"size:64" json:"roleKey"`
	Method     string    `gorm:"size:16" json:"method"`
	Path       string    `gorm:"size:512" json:"path"`
	StatusCode int       `json:"statusCode"`
	DurationMs int64     `json:"durationMs"`
	IP         string    `gorm:"size:64" json:"ip"`
	Message    string    `gorm:"size:255" json:"message"`
	CreatedAt  time.Time `gorm:"index" json:"createdAt"`
}

func (SysOperationLog) TableName() string { return "sys_operation_log" }

type CineRuntimeConfig struct {
	ID         string `gorm:"primaryKey;size:64"`
	Ciphertext []byte `gorm:"type:blob;not null"`
	Nonce      []byte `gorm:"type:blob;not null"`
	KeyVersion int    `gorm:"not null"`
	Version    int    `gorm:"not null"`
	UpdatedBy  uint   `gorm:"not null;default:0"`
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

func (CineRuntimeConfig) TableName() string { return "cine_runtime_configs" }
