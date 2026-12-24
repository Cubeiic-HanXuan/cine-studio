package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
)

// WorkerManager owns the loopback Node media engine. In production it may also
// attach to an already-running worker via CINE_WORKER_URL; in both cases the
// worker must present the per-process token on every request.
type WorkerManager struct {
	cfg      *AppConfig
	client   *http.Client
	cmd      *exec.Cmd
	done     chan error
	stopOnce sync.Once
}

func newWorkerManager(cfg *AppConfig) (*WorkerManager, error) {
	if cfg.WorkerExternal {
		if cfg.WorkerToken == "" {
			return nil, errors.New("使用 CINE_WORKER_URL 时必须同时设置 CINE_WORKER_TOKEN")
		}
	} else if cfg.WorkerToken == "" {
		buf := make([]byte, 32)
		if _, err := rand.Read(buf); err != nil {
			return nil, err
		}
		cfg.WorkerToken = hex.EncodeToString(buf)
	}
	return &WorkerManager{
		cfg:    cfg,
		client: &http.Client{Timeout: 3 * time.Second},
	}, nil
}

func (w *WorkerManager) Start(ctx context.Context) error {
	if w.cfg.WorkerExternal {
		return w.waitReady(ctx, 20*time.Second)
	}
	env := workerEnvironment(w.cfg)
	cmd := exec.Command(w.cfg.NodePath, "server.js")
	cmd.Dir = w.cfg.RootDir
	cmd.Env = env
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("启动 Node worker 失败: %w", err)
	}
	w.cmd = cmd
	w.done = make(chan error, 1)
	go func() {
		w.done <- cmd.Wait()
	}()
	if err := w.waitReady(ctx, 25*time.Second); err != nil {
		w.Stop()
		return err
	}
	return nil
}

func (w *WorkerManager) waitReady(ctx context.Context, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	url := w.cfg.WorkerURL + "/api/session"
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		req.Header.Set("X-Cine-Worker-Token", w.cfg.WorkerToken)
		resp, err := w.client.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
		}
		if w.done != nil {
			select {
			case exitErr := <-w.done:
				w.done = nil
				return fmt.Errorf("Node worker 提前退出: %v", exitErr)
			default:
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("等待 Node worker 就绪超时: %s", w.cfg.WorkerURL)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func (w *WorkerManager) Stop() {
	w.stopOnce.Do(func() {
		if w.cmd == nil || w.cmd.Process == nil {
			return
		}
		_ = w.cmd.Process.Signal(syscall.SIGTERM)
		if w.done != nil {
			select {
			case <-w.done:
			case <-time.After(5 * time.Second):
				_ = w.cmd.Process.Kill()
				<-w.done
			}
		}
	})
}

func workerEnvironment(cfg *AppConfig) []string {
	blocked := map[string]bool{
		"CINE_ACCESS_TOKEN":   true,
		"CINE_JWT_SECRET":     true,
		"CINE_MASTER_KEY":     true,
		"CINE_ADMIN_PASSWORD": true,
		"CINE_ADMIN_USER":     true,
		"CINE_AUTH_MODE":      true,
		"CINE_WORKER_MODE":    true,
		"CINE_WORKER_TOKEN":   true,
		"CINE_WORKER_URL":     true,
		"CINE_WORKER_PORT":    true,
		"CINE_COOKIE_SECURE":  true,
		"CINE_PUBLIC_ORIGIN":  true,
		"PORT":                true,
		"HOST":                true,
	}
	env := make([]string, 0, len(os.Environ())+8)
	for _, item := range os.Environ() {
		key := item
		if idx := strings.IndexByte(item, '='); idx >= 0 {
			key = item[:idx]
		}
		if blocked[key] {
			continue
		}
		env = append(env, item)
	}
	env = append(env,
		"CINE_WORKER_MODE=1",
		"CINE_WORKER_TOKEN="+cfg.WorkerToken,
		"CINE_CONTROL_URL="+cfg.controlURL(),
		"CINE_DATA_DIR="+cfg.DataDir,
		"HOST=127.0.0.1",
		"PORT="+strconv.Itoa(cfg.WorkerPort),
	)
	return env
}

// workerTokenMiddleware protects both the config handshake and all proxied
// worker endpoints. The token is a random 256-bit value generated per run.
func workerTokenMiddleware(expected string) gin.HandlerFunc {
	return func(c *gin.Context) {
		supplied := c.GetHeader("X-Cine-Worker-Token")
		if expected == "" || !constantTimeEqual(supplied, expected) {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error": "worker access denied", "code": "WORKER_TOKEN_INVALID",
			})
			return
		}
		c.Next()
	}
}
