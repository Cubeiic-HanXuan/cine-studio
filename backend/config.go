package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	defaultPublicPort = 8787
	defaultWorkerPort = 8788
	defaultSessionTTL = 12 * time.Hour
)

// AppConfig is the runtime configuration for the go-admin based control plane.
// Secrets are loaded separately (loadJWTSecret/loadMasterKey) so they are never
// printed or persisted in the application database in plaintext.
type AppConfig struct {
	RootDir        string
	DataDir        string
	DBPath         string
	PublicDir      string
	Host           string
	Port           int
	WorkerPort     int
	WorkerURL      string
	WorkerToken    string
	WorkerExternal bool
	NodePath       string
	AccessToken    string
	AdminUser      string
	AdminPass      string
	AuthMode       string
	PublicOrigin   string
	CookieSecure   bool
	SessionTTL     time.Duration
	JWTSecret      string
	MasterKey      []byte
}

func envOr(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func envInt(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 || n > 65535 {
		return fallback
	}
	return n
}

func envPositiveInt(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 {
		return fallback
	}
	return n
}

func envBool(key string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(key))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func findProjectRoot(start string) (string, error) {
	abs, err := filepath.Abs(start)
	if err != nil {
		return "", err
	}
	for i := 0; i < 10; i++ {
		if _, err := os.Stat(filepath.Join(abs, "server.js")); err == nil {
			if _, err := os.Stat(filepath.Join(abs, "package.json")); err == nil {
				return abs, nil
			}
		}
		parent := filepath.Dir(abs)
		if parent == abs {
			break
		}
		abs = parent
	}
	return "", errors.New("找不到 CineStudio 项目根目录（需要 server.js 与 package.json），请用 -root 指定")
}

func parseAppConfig(args []string) (*AppConfig, error) {
	fs := flag.NewFlagSet("cine-backend", flag.ContinueOnError)
	rootFlag := fs.String("root", envOr("CINE_ROOT", ""), "CineStudio project root")
	hostFlag := fs.String("host", envOr("HOST", "127.0.0.1"), "public listen host")
	portFlag := fs.Int("port", envInt("PORT", defaultPublicPort), "public listen port")
	workerPortFlag := fs.Int("worker-port", envInt("CINE_WORKER_PORT", defaultWorkerPort), "loopback Node worker port")
	dataDirFlag := fs.String("data-dir", envOr("CINE_DATA_DIR", ""), "data directory (default <root>/data)")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	if *portFlag < 1 || *portFlag > 65535 || *workerPortFlag < 1 || *workerPortFlag > 65535 {
		return nil, errors.New("端口必须在 1–65535 之间")
	}
	root := *rootFlag
	if root == "" {
		cwd, _ := os.Getwd()
		found, err := findProjectRoot(cwd)
		if err != nil {
			return nil, err
		}
		root = found
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if _, err := os.Stat(filepath.Join(root, "server.js")); err != nil {
		return nil, fmt.Errorf("项目根目录缺少 server.js: %s", root)
	}
	dataDir := *dataDirFlag
	if dataDir == "" {
		dataDir = filepath.Join(root, "data")
	}
	dataDir, err = filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	ttlSeconds := envPositiveInt("CINE_SESSION_TTL", int(defaultSessionTTL/time.Second))
	publicOrigin := strings.TrimRight(envOr("CINE_PUBLIC_ORIGIN", ""), "/")
	cfg := &AppConfig{
		RootDir:        root,
		DataDir:        dataDir,
		DBPath:         filepath.Join(dataDir, "studio.sqlite"),
		PublicDir:      filepath.Join(root, "public"),
		Host:           *hostFlag,
		Port:           *portFlag,
		WorkerPort:     *workerPortFlag,
		WorkerURL:      strings.TrimRight(envOr("CINE_WORKER_URL", ""), "/"),
		WorkerExternal: strings.TrimSpace(os.Getenv("CINE_WORKER_URL")) != "",
		WorkerToken:    envOr("CINE_WORKER_TOKEN", ""),
		NodePath:       envOr("CINE_NODE_PATH", "node"),
		AccessToken:    envOr("CINE_ACCESS_TOKEN", ""),
		AdminUser:      envOr("CINE_ADMIN_USER", "admin"),
		AdminPass:      os.Getenv("CINE_ADMIN_PASSWORD"),
		AuthMode:       strings.ToLower(envOr("CINE_AUTH_MODE", "auto")),
		PublicOrigin:   publicOrigin,
		CookieSecure:   envBool("CINE_COOKIE_SECURE") || strings.HasPrefix(publicOrigin, "https://"),
		SessionTTL:     time.Duration(ttlSeconds) * time.Second,
	}
	if cfg.AuthMode != "auto" && cfg.AuthMode != "required" && cfg.AuthMode != "local" {
		return nil, errors.New("CINE_AUTH_MODE 只能是 auto、required 或 local")
	}
	if cfg.SessionTTL < 5*time.Minute {
		return nil, errors.New("CINE_SESSION_TTL 不能小于 300 秒")
	}
	if !isLoopbackHost(cfg.Host) && cfg.AuthMode == "local" {
		return nil, errors.New("非回环监听不能使用 CINE_AUTH_MODE=local")
	}
	if !isLoopbackHost(cfg.Host) && !cfg.authRequired() {
		return nil, errors.New("非回环监听必须设置 CINE_ACCESS_TOKEN、CINE_ADMIN_PASSWORD 或 CINE_AUTH_MODE=required")
	}
	if cfg.WorkerURL == "" {
		cfg.WorkerURL = fmt.Sprintf("http://127.0.0.1:%d", cfg.WorkerPort)
	}
	return cfg, nil
}

func isLoopbackHost(host string) bool {
	trimmed := strings.Trim(host, "[]")
	if strings.EqualFold(trimmed, "localhost") {
		return true
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

func (c *AppConfig) authRequired() bool {
	switch c.AuthMode {
	case "required":
		return true
	case "local":
		return false
	default:
		return c.AccessToken != "" || c.AdminPass != ""
	}
}

func (c *AppConfig) controlURL() string {
	host := c.Host
	if host == "0.0.0.0" || host == "" || strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	if host == "::" {
		host = "::1"
	}
	return "http://" + net.JoinHostPort(strings.Trim(host, "[]"), strconv.Itoa(c.Port))
}

func ensureDataDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

func loadJWTSecret(cfg *AppConfig) (string, error) {
	if value := strings.TrimSpace(os.Getenv("CINE_JWT_SECRET")); value != "" {
		if len(value) < 32 {
			return "", errors.New("CINE_JWT_SECRET 至少需要 32 个字符")
		}
		return value, nil
	}
	path := filepath.Join(cfg.DataDir, ".jwt-secret")
	if data, err := os.ReadFile(path); err == nil {
		value := strings.TrimSpace(string(data))
		if len(value) < 32 {
			return "", fmt.Errorf("JWT 密钥文件无效: %s", path)
		}
		_ = os.Chmod(path, 0o600)
		return value, nil
	} else if !os.IsNotExist(err) {
		return "", err
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	value := hex.EncodeToString(buf)
	if err := os.WriteFile(path, []byte(value+"\n"), 0o600); err != nil {
		return "", err
	}
	return value, nil
}

func parseMasterKey(value string) ([]byte, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, errors.New("empty master key")
	}
	if raw, err := hex.DecodeString(value); err == nil && len(raw) == 32 {
		return raw, nil
	}
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if raw, err := enc.DecodeString(value); err == nil && len(raw) == 32 {
			return raw, nil
		}
	}
	return nil, errors.New("master key 必须是 32 字节密钥的 base64 或 64 位十六进制表示")
}

func loadMasterKey(cfg *AppConfig) ([]byte, error) {
	if value := strings.TrimSpace(os.Getenv("CINE_MASTER_KEY")); value != "" {
		key, err := parseMasterKey(value)
		if err != nil {
			return nil, fmt.Errorf("CINE_MASTER_KEY 无效: %w", err)
		}
		return key, nil
	}
	path := filepath.Join(cfg.DataDir, ".master-key")
	if data, err := os.ReadFile(path); err == nil {
		key, err := parseMasterKey(string(data))
		if err != nil {
			return nil, fmt.Errorf("master key 文件无效 (%s): %w", path, err)
		}
		_ = os.Chmod(path, 0o600)
		return key, nil
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, []byte(base64.StdEncoding.EncodeToString(buf)+"\n"), 0o600); err != nil {
		return nil, err
	}
	return buf, nil
}
