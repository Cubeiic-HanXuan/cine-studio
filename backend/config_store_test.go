package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testConfig(t *testing.T) *AppConfig {
	t.Helper()
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	if err := ensureDataDir(dataDir); err != nil {
		t.Fatalf("ensure data dir: %v", err)
	}
	return &AppConfig{
		RootDir:    dir,
		DataDir:    dataDir,
		DBPath:     filepath.Join(dataDir, "studio.sqlite"),
		PublicDir:  filepath.Join(dir, "public"),
		Host:       "127.0.0.1",
		Port:       8787,
		WorkerPort: 8788,
		WorkerURL:  "http://127.0.0.1:8788",
		AdminUser:  "admin",
		AdminPass:  "AdminPass123!",
		AuthMode:   "auto",
		SessionTTL: time.Hour,
		JWTSecret:  strings.Repeat("j", 48),
		MasterKey:  bytes.Repeat([]byte{0x42}, 32),
	}
}

func openTestStore(t *testing.T, cfg *AppConfig) (*ConfigStore, *Keyring) {
	t.Helper()
	db, err := openDatabase(cfg.DBPath)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if err := seedBaseData(db, cfg); err != nil {
		t.Fatalf("seed base data: %v", err)
	}
	keyring, err := newKeyring(cfg.MasterKey)
	if err != nil {
		t.Fatalf("new keyring: %v", err)
	}
	return newConfigStore(db, keyring), keyring
}

func TestKeyringRoundTripAndTamper(t *testing.T) {
	keyring, err := newKeyring(bytes.Repeat([]byte{0x11}, 32))
	if err != nil {
		t.Fatal(err)
	}
	secret := []byte("sk-test-secret")
	ciphertext, nonce, err := keyring.Encrypt(secret)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(ciphertext, secret) {
		t.Fatal("ciphertext contains plaintext")
	}
	plain, err := keyring.Decrypt(ciphertext, nonce)
	if err != nil || !bytes.Equal(plain, secret) {
		t.Fatalf("decrypt mismatch: %v", err)
	}
	ciphertext[0] ^= 0xff
	if _, err := keyring.Decrypt(ciphertext, nonce); err == nil {
		t.Fatal("tampered ciphertext was accepted")
	}
}

func TestImportLegacyConfigEncryptsAndRemovesPlaintext(t *testing.T) {
	cfg := testConfig(t)
	store, _ := openTestStore(t, cfg)
	legacyPath := filepath.Join(cfg.DataDir, "config.json")
	secret := "sk-legacy-secret-value-0123456789"
	legacy := map[string]any{
		"provider": "agnes",
		"model":    "agnes-video-2.5",
		"apiKey":   secret,
		"providers": map[string]any{
			"agnes": map[string]any{"apiKey": secret, "baseUrl": "https://api.example.test/v1"},
		},
		"customModels": map[string]any{
			"agnes": []any{map[string]any{"id": "custom-model", "kind": "video"}},
		},
	}
	raw, _ := json.Marshal(legacy)
	if err := os.WriteFile(legacyPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	imported, err := store.ImportLegacyConfig(legacyPath)
	if err != nil {
		t.Fatalf("import: %v", err)
	}
	if !imported {
		t.Fatal("expected import to happen")
	}
	if _, err := os.Stat(legacyPath); !os.IsNotExist(err) {
		t.Fatalf("plaintext config.json still exists: %v", err)
	}
	loaded, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	if loaded["apiKey"] != secret {
		t.Fatalf("loaded config lost apiKey: %#v", loaded["apiKey"])
	}
	backups, err := filepath.Glob(filepath.Join(cfg.DataDir, "backups", "pre-go-admin-*", "config.json.enc"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("encrypted backup not found: %v, %v", backups, err)
	}
	backup, _ := os.ReadFile(backups[0])
	if bytes.Contains(backup, []byte(secret)) {
		t.Fatal("encrypted backup contains plaintext secret")
	}
	// The database (and WAL) must not contain the plaintext secret either.
	db, err := openDatabase(cfg.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	_ = db.Exec("PRAGMA wal_checkpoint(TRUNCATE)").Error
	if sqlDB, err := db.DB(); err == nil {
		_ = sqlDB.Close()
	}
	err = filepath.Walk(cfg.DataDir, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil || info.IsDir() {
			return walkErr
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if bytes.Contains(data, []byte(secret)) {
			t.Fatalf("plaintext secret found on disk in %s", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// A second import is a no-op.
	importedAgain, err := store.ImportLegacyConfig(legacyPath)
	if err != nil || importedAgain {
		t.Fatalf("unexpected second import: imported=%v err=%v", importedAgain, err)
	}
}

func TestImportInvalidConfigDoesNotDeleteOriginal(t *testing.T) {
	cfg := testConfig(t)
	store, _ := openTestStore(t, cfg)
	legacyPath := filepath.Join(cfg.DataDir, "config.json")
	if err := os.WriteFile(legacyPath, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if imported, err := store.ImportLegacyConfig(legacyPath); err == nil || imported {
		t.Fatalf("expected invalid config error, imported=%v err=%v", imported, err)
	}
	if _, err := os.Stat(legacyPath); err != nil {
		t.Fatalf("invalid original should be preserved: %v", err)
	}
}

func TestConfigStoreRejectsTamperedCiphertext(t *testing.T) {
	cfg := testConfig(t)
	store, _ := openTestStore(t, cfg)
	if _, err := store.Save(map[string]any{"apiKey": "sk-tamper-test"}, 0); err != nil {
		t.Fatal(err)
	}
	db, err := openDatabase(cfg.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	}()
	var row CineRuntimeConfig
	if err := db.First(&row, "id = ?", runtimeConfigID).Error; err != nil {
		t.Fatal(err)
	}
	row.Ciphertext[0] ^= 0xff
	if err := db.Model(&CineRuntimeConfig{}).Where("id = ?", runtimeConfigID).Update("ciphertext", row.Ciphertext).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := store.Load(); err == nil {
		t.Fatal("tampered config was accepted")
	}
}

func TestConfigStoreRemovesLeftoverLegacyFileWhenDBExists(t *testing.T) {
	cfg := testConfig(t)
	store, _ := openTestStore(t, cfg)
	if _, err := store.Save(map[string]any{"apiKey": "db-secret-value"}, 0); err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(cfg.DataDir, "config.json")
	leftover := "sk-leftover-plaintext-secret"
	if err := os.WriteFile(legacyPath, []byte(`{"apiKey":"`+leftover+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	imported, err := store.ImportLegacyConfig(legacyPath)
	if err != nil {
		t.Fatalf("cleanup leftover: %v", err)
	}
	if imported {
		t.Fatal("existing DB config must remain authoritative")
	}
	if _, err := os.Stat(legacyPath); !os.IsNotExist(err) {
		t.Fatalf("leftover plaintext config still exists: %v", err)
	}
	loaded, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	if loaded["apiKey"] != "db-secret-value" {
		t.Fatalf("DB config was unexpectedly replaced: %#v", loaded["apiKey"])
	}
	backups, err := filepath.Glob(filepath.Join(cfg.DataDir, "backups", "pre-go-admin-*", "config.json.enc"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("leftover encrypted backup missing: %v, %v", backups, err)
	}
}

func TestSeedAdminUsesBcryptAndCasbinPolicies(t *testing.T) {
	cfg := testConfig(t)
	db, err := openDatabase(cfg.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	}()
	if err := seedBaseData(db, cfg); err != nil {
		t.Fatal(err)
	}
	auth, err := newAuthService(cfg, db)
	if err != nil {
		t.Fatal(err)
	}
	identity, err := auth.authenticate(loginInput{Username: "admin", Password: cfg.AdminPass})
	if err != nil {
		t.Fatalf("authenticate admin: %v", err)
	}
	if !identity.IsAdmin || identity.RoleKey != "admin" {
		t.Fatalf("unexpected admin identity: %#v", identity)
	}
	if _, err := auth.authenticate(loginInput{Username: "admin", Password: "wrong-password"}); err == nil {
		t.Fatal("wrong password was accepted")
	}
	var user SysUser
	if err := db.Where("username = ?", "admin").First(&user).Error; err != nil {
		t.Fatal(err)
	}
	if user.Password == cfg.AdminPass || !strings.HasPrefix(user.Password, "$2") {
		t.Fatalf("password is not bcrypt hashed: %q", user.Password)
	}
	if allowed, err := auth.enforcer.Enforce("viewer", "/api/state", "GET"); err != nil || !allowed {
		t.Fatalf("viewer GET should be allowed: allowed=%v err=%v", allowed, err)
	}
	if allowed, err := auth.enforcer.Enforce("viewer", "/api/state", "POST"); err != nil || allowed {
		t.Fatalf("viewer POST should be denied: allowed=%v err=%v", allowed, err)
	}
	if allowed, err := auth.enforcer.Enforce("editor", "/api/videos", "POST"); err != nil || !allowed {
		t.Fatalf("editor POST should be allowed: allowed=%v err=%v", allowed, err)
	}
	if !isAdminOnlyWrite("POST", "/api/settings") || !isAdminOnlyWrite("POST", "/api/backups") {
		t.Fatal("sensitive writes must be admin-only")
	}
	if isAdminOnlyWrite("GET", "/api/settings") {
		t.Fatal("GET settings is allowed for authenticated roles (secrets are masked)")
	}
}
