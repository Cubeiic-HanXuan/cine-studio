package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

func main() {
	cfg, err := parseAppConfig(os.Args[1:])
	if err != nil {
		log.Fatalf("配置错误: %v", err)
	}
	if err := ensureDataDir(cfg.DataDir); err != nil {
		log.Fatalf("数据目录不可用: %v", err)
	}
	cfg.JWTSecret, err = loadJWTSecret(cfg)
	if err != nil {
		log.Fatalf("JWT 密钥初始化失败: %v", err)
	}
	cfg.MasterKey, err = loadMasterKey(cfg)
	if err != nil {
		log.Fatalf("master key 初始化失败: %v", err)
	}
	keyring, err := newKeyring(cfg.MasterKey)
	if err != nil {
		log.Fatalf("加密初始化失败: %v", err)
	}

	db, err := openDatabase(cfg.DBPath)
	if err != nil {
		log.Fatalf("数据库初始化失败: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		log.Fatalf("数据库连接不可用: %v", err)
	}
	defer sqlDB.Close()

	if err := seedBaseData(db, cfg); err != nil {
		log.Fatalf("go-admin 基础数据初始化失败: %v", err)
	}
	configStore := newConfigStore(db, keyring)
	imported, err := configStore.ImportLegacyConfig(filepath.Join(cfg.DataDir, "config.json"))
	if err != nil {
		log.Fatalf("%v", err)
	}
	if imported {
		log.Printf("已迁移旧 config.json 到加密数据库，并生成加密备份")
	}
	if _, err := configStore.Load(); err != nil {
		log.Fatalf("配置解密失败（请检查 master key 是否与数据库匹配）: %v", err)
	}
	auth, err := newAuthService(cfg, db)
	if err != nil {
		log.Fatalf("认证服务初始化失败: %v", err)
	}
	worker, err := newWorkerManager(cfg)
	if err != nil {
		log.Fatalf("worker 配置错误: %v", err)
	}
	server, err := newServer(cfg, db, auth, configStore, worker)
	if err != nil {
		log.Fatalf("HTTP 服务初始化失败: %v", err)
	}

	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("监听 %s 失败: %v", addr, err)
	}
	httpServer := &http.Server{
		Handler:           server.engine,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}
	serveErr := make(chan error, 1)
	go func() {
		if err := httpServer.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErr <- err
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := worker.Start(ctx); err != nil {
		_ = httpServer.Close()
		worker.Stop()
		if ctx.Err() != nil {
			log.Printf("启动已取消")
			return
		}
		log.Fatalf("媒体引擎启动失败: %v", err)
	}
	server.ready.Store(true)
	log.Printf("CineStudio go-admin 控制面已启动: http://localhost:%d", cfg.Port)
	if cfg.authRequired() {
		log.Printf("认证模式: required（go-admin JWT / Casbin RBAC）")
		initialPath := filepath.Join(cfg.DataDir, ".initial-admin-password")
		if _, err := os.Stat(initialPath); err == nil {
			log.Printf("如尚未设置 CINE_ADMIN_PASSWORD，初始管理员密码在 %s", initialPath)
		}
	} else {
		log.Printf("认证模式: local（仅回环本机，自动使用本地管理员）")
	}
	log.Printf("配置存储: AES-256-GCM 加密 / SQLite %s", cfg.DBPath)
	log.Printf("媒体引擎: %s（仅回环 + worker token）", cfg.WorkerURL)

	select {
	case <-ctx.Done():
	case err := <-serveErr:
		log.Printf("HTTP 服务异常退出: %v", err)
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(shutdownCtx); err != nil {
		log.Printf("HTTP 服务关闭超时: %v", err)
	}
	worker.Stop()
	log.Printf("CineStudio 已停止")
}
