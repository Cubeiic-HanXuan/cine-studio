package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const runtimeConfigID = "workspace"

// ConfigStore owns the encrypted runtime configuration document. Node's
// provider/model validation stays in one place, while all persistence and
// secret-at-rest protection lives in the go-admin control plane.
type ConfigStore struct {
	db      *gorm.DB
	keyring *Keyring
	mu      sync.Mutex
}

func newConfigStore(db *gorm.DB, keyring *Keyring) *ConfigStore {
	return &ConfigStore{db: db, keyring: keyring}
}

func (s *ConfigStore) Load() (map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

func (s *ConfigStore) loadLocked() (map[string]any, error) {
	var row CineRuntimeConfig
	err := s.db.First(&row, "id = ?", runtimeConfigID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return map[string]any{}, nil
	}
	if err != nil {
		return nil, err
	}
	if row.KeyVersion != currentKeyVersion {
		return nil, fmt.Errorf("不支持的配置密钥版本 %d", row.KeyVersion)
	}
	plaintext, err := s.keyring.Decrypt(row.Ciphertext, row.Nonce)
	if err != nil {
		return nil, err
	}
	var cfg map[string]any
	if err := json.Unmarshal(plaintext, &cfg); err != nil {
		return nil, fmt.Errorf("配置密文内容不是有效 JSON: %w", err)
	}
	if cfg == nil {
		cfg = map[string]any{}
	}
	return cfg, nil
}

func (s *ConfigStore) Save(cfg map[string]any, updatedBy uint) (int, error) {
	if cfg == nil {
		return 0, errors.New("配置不能为空")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveLocked(cfg, updatedBy)
}

func (s *ConfigStore) saveLocked(cfg map[string]any, updatedBy uint) (int, error) {
	plaintext, err := json.Marshal(cfg)
	if err != nil {
		return 0, err
	}
	ciphertext, nonce, err := s.keyring.Encrypt(plaintext)
	if err != nil {
		return 0, err
	}
	version := 1
	var result int
	err = s.db.Transaction(func(tx *gorm.DB) error {
		var existing CineRuntimeConfig
		findErr := tx.First(&existing, "id = ?", runtimeConfigID).Error
		if findErr != nil && !errors.Is(findErr, gorm.ErrRecordNotFound) {
			return findErr
		}
		now := time.Now().UTC()
		if findErr == nil {
			version = existing.Version + 1
		}
		row := CineRuntimeConfig{
			ID:         runtimeConfigID,
			Ciphertext: ciphertext,
			Nonce:      nonce,
			KeyVersion: currentKeyVersion,
			Version:    version,
			UpdatedBy:  updatedBy,
			CreatedAt:  now,
			UpdatedAt:  now,
		}
		if err := tx.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "id"}},
			DoUpdates: clause.AssignmentColumns([]string{
				"ciphertext", "nonce", "key_version", "version", "updated_by", "updated_at",
			}),
		}).Create(&row).Error; err != nil {
			return err
		}
		result = version
		return nil
	})
	if err != nil {
		return 0, err
	}
	return result, nil
}

func (s *ConfigStore) Status() (map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var row CineRuntimeConfig
	err := s.db.First(&row, "id = ?", runtimeConfigID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return map[string]any{
			"configured": false,
			"version":    0,
			"keyVersion": currentKeyVersion,
			"storage":    "aes-256-gcm",
		}, nil
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"configured": true,
		"version":    row.Version,
		"keyVersion": row.KeyVersion,
		"storage":    "aes-256-gcm",
		"updatedAt":  row.UpdatedAt,
		"updatedBy":  row.UpdatedBy,
		"bytes":      len(row.Ciphertext),
	}, nil
}

// ImportLegacyConfig migrates data/config.json once. The plaintext file is
// removed only after the encrypted DB row and an encrypted backup both exist.
func (s *ConfigStore) ImportLegacyConfig(path string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var existing CineRuntimeConfig
	err := s.db.First(&existing, "id = ?", runtimeConfigID).Error
	if err == nil {
		// Crash recovery: if a previous run saved the DB row but did not get
		// to remove the legacy file, secure and remove the leftover plaintext.
		// The DB remains authoritative in this case.
		if raw, readErr := os.ReadFile(path); readErr == nil {
			if backupErr := s.writeEncryptedBackup(path, raw); backupErr != nil {
				return false, fmt.Errorf("清理遗留明文配置前无法生成加密备份: %w", backupErr)
			}
			if removeErr := os.Remove(path); removeErr != nil {
				return false, fmt.Errorf("无法删除遗留明文配置 %s: %w", path, removeErr)
			}
		} else if !errors.Is(readErr, os.ErrNotExist) {
			return false, readErr
		}
		return false, nil
	}
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return false, err
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return false, fmt.Errorf("迁移停止：%s 损坏或格式无效，原文件未改动: %w", path, err)
	}
	if cfg == nil {
		return false, fmt.Errorf("迁移停止：%s 不是 JSON 对象，原文件未改动", path)
	}
	if _, err := s.saveLocked(cfg, 0); err != nil {
		return false, err
	}
	// From this point on, undo the new row if we cannot secure/remove the
	// plaintext source, so a restart can retry the whole migration.
	rollback := func() {
		_ = s.db.Where("id = ?", runtimeConfigID).Delete(&CineRuntimeConfig{}).Error
	}
	if err := s.writeEncryptedBackup(path, raw); err != nil {
		rollback()
		return false, fmt.Errorf("旧配置加密备份失败，迁移已回滚: %w", err)
	}
	if err := os.Remove(path); err != nil {
		rollback()
		return false, fmt.Errorf("旧配置已导入，但无法删除明文文件 %s，迁移已回滚: %w", path, err)
	}
	return true, nil
}

func (s *ConfigStore) writeEncryptedBackup(source string, raw []byte) error {
	backupDir := filepath.Join(filepath.Dir(source), "backups", "pre-go-admin-"+time.Now().UTC().Format("20060102T150405.000000000Z"))
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		return err
	}
	ciphertext, nonce, err := s.keyring.Encrypt(raw)
	if err != nil {
		return err
	}
	envelope := map[string]any{
		"format":     "cine-config-backup-v1",
		"algorithm":  "aes-256-gcm",
		"keyVersion": currentKeyVersion,
		"nonce":      base64.StdEncoding.EncodeToString(nonce),
		"ciphertext": base64.StdEncoding.EncodeToString(ciphertext),
	}
	body, err := json.MarshalIndent(envelope, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(backupDir, "config.json.enc"), append(body, '\n'), 0o600); err != nil {
		return err
	}
	digest := sha256.Sum256(raw)
	meta := map[string]any{
		"source":     filepath.Base(source),
		"sha256":     hex.EncodeToString(digest[:]),
		"migratedAt": time.Now().UTC().Format(time.RFC3339Nano),
		"note":       "明文配置已迁移至 cine_runtime_configs；此文件使用同一 master key 加密，不包含明文密钥。",
	}
	metaBody, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(backupDir, "metadata.json"), append(metaBody, '\n'), 0o600)
}
