# CineStudio go-admin 控制面

这是 CineStudio 的 Go 后端，基于
[go-admin](https://github.com/go-admin-team/go-admin) 的核心框架与权限模型二次开发：

- 使用 `github.com/go-admin-team/go-admin-core/v2 v2.11.0` 的 `jwtauth` 生成/校验 JWT；
- 沿用 go-admin 的 `sys_user / sys_role / sys_api / casbin_rule` 表命名、bcrypt 密码、
  角色权限与 `/api/v1` 管理接口约定；
- 复用 go-admin 的 Gin + GORM 分层方式，但只加入 CineStudio 需要的模块，没有引入
  整套 go-admin 示例、代码生成器和前端后台。

上游参考版本：go-admin `e39e4669222b0f9b58f9dd66a0c1c179265e49d9`（2026-12-08）。
许可证与版权声明见 [NOTICE.md](NOTICE.md) 与仓库根目录 `LICENSE`。

## 运行位置

```text
浏览器 → Go 控制面（127.0.0.1:8787）
              ├─ 静态前端 public/
              ├─ 认证 / RBAC / 审计 / 加密配置
              └─ /api/* 反向代理（回环 + 每进程随机 token）
                        ↓
                 Node 媒体引擎（127.0.0.1:8788）
                 供应商 / FFmpeg / 任务调度 / 领域数据
```

从仓库根目录启动：

```bash
pnpm start              # 构建并启动 Go 控制面，由它启动并托管 Node worker
pnpm build:backend      # 构建 backend/bin/cine-backend
pnpm start:legacy       # 仅启动原 Node 单进程（回退/排障）
```

启动脚本会设置 `GOTOOLCHAIN=auto` 并移除会禁用自动切换的 `GOROOT` 环境变量，
让较旧的 Go 自动下载 `go.mod` 指定的 1.27.1 工具链；如需覆盖可设置
`CINE_GO_TOOLCHAIN`。

## 目录

| 文件 | 作用 |
| --- | --- |
| `main.go` | 启动顺序、优雅退出、密钥与配置迁移 |
| `config.go` | 环境变量/命令行配置、权限模式校验 |
| `models.go` | go-admin `sys_*` 表与加密配置表 GORM 模型 |
| `database.go` | SQLite 连接、AutoMigrate、角色/管理员/API 目录种子 |
| `crypto.go` | AES-256-GCM 加解密 |
| `config_store.go` | 加密配置读写、旧 `config.json` 一次性迁移与加密备份 |
| `auth.go` | JWT、bcrypt 登录、Casbin、会话/限流、审计 |
| `admin.go` | `/api/v1` 用户/角色/日志/配置状态管理接口 |
| `server.go` | 路由、安全头、Host/Origin 校验、反向代理、静态文件 |
| `worker.go` | 启动/停止 Node worker、token 注入、环境变量隔离 |
| `*_test.go` | 加密、迁移、种子、RBAC 单元测试 |

## 数据表

原有 Node 领域表 `meta / entities / revisions / jobs` 保留在同一 SQLite 文件中，
Go 不重复建项目/镜头表。新增：

| 表 | 说明 |
| --- | --- |
| `sys_user` | 用户、bcrypt 密码、角色、启用状态、软删除 |
| `sys_role` | admin / editor / viewer |
| `sys_api` | 管理 API 目录（展示/审计对照） |
| `casbin_rule` | Casbin 角色 → 路径正则 → 方法策略 |
| `sys_login_log` | 登录成功/失败审计 |
| `sys_operation_log` | 写操作审计（不记录 body/query/header） |
| `cine_runtime_configs` | AES-256-GCM 加密的运行时配置，含厂商密钥、模型与预算 |

`data/config.json` 迁移后会被删除；加密备份位于
`data/backups/pre-go-admin-<时间>/config.json.enc`。`.master-key`（或
`CINE_MASTER_KEY`）丢失会导致配置密文不可恢复，必须与数据库一起备份到受控位置。

## 认证与角色

- `POST /api/session`：兼容 `{token}` 共享口令，也支持 `{username,password}`。
- `POST /api/v1/login`：go-admin 风格登录，响应包含 `code/msg/data.token`，并设置
  HttpOnly + SameSite=Strict 的 `cine_jwt` Cookie。
- `POST /api/v1/logout`、`GET /api/v1/getInfo`：任何已登录用户。
- `/api/v1/sys-user`（GET/POST，`/:id` PUT/DELETE）、`/api/v1/sys-role`、
  `/api/v1/sys-operation-log`、`/api/v1/sys-login-log`、`/api/v1/config-status`：
  仅 `admin`。
- `admin`：全部权限；`editor`：业务读写；`viewer`：仅 GET/HEAD。
- 非管理员不能修改 `/api/settings*`、`/api/backups`、`/api/trash/restore`、
  `/api/production/settings` 等安全设置，即使有业务写权限也会被拒绝。
- 回环监听且没有设置 `CINE_ACCESS_TOKEN` / `CINE_ADMIN_PASSWORD` 时为本地单用户
  自动管理员模式；非回环监听必须启用认证。单工作区内角色隔离，不做逐项目所有权。

## 主要环境变量

| 变量 | 说明 |
| --- | --- |
| `HOST` / `PORT` | 公网监听，默认 `127.0.0.1:8787` |
| `CINE_AUTH_MODE` | `auto`（默认）/ `required` / `local`；非回环不能用 `local` |
| `CINE_ACCESS_TOKEN` | 兼容旧共享口令，登录后换 JWT |
| `CINE_ADMIN_USER` / `CINE_ADMIN_PASSWORD` | 首次创建的管理员账号；密码留空则随机生成并写入 `data/.initial-admin-password` |
| `CINE_JWT_SECRET` | JWT HS256 密钥（≥32 字符）；未设置时生成 `data/.jwt-secret` |
| `CINE_MASTER_KEY` | 32 字节配置加密密钥（base64/hex）；未设置时生成 `data/.master-key` |
| `CINE_COOKIE_SECURE=1` | HTTPS 部署时设置；`CINE_PUBLIC_ORIGIN=https://…` 会自动启用 |
| `CINE_PUBLIC_ORIGIN` | 反向代理后的公开 Origin，用于同源校验与 Secure Cookie |
| `CINE_TRUST_PROXY=loopback` | 仅本机受信任反向代理终止 TLS 时启用 |
| `CINE_ALLOWED_HOSTS` | 非回环/代理部署时的 Host 白名单，逗号分隔 |
| `CINE_WORKER_PORT` | Node 媒体引擎回环端口，默认 8788 |
| `CINE_WORKER_URL` / `CINE_WORKER_TOKEN` | 使用外部 worker 时的地址与 token（两者必须同时设置） |
| `CINE_NODE_PATH` | Node 可执行文件，默认 `node` |
| `CINE_DATA_DIR` | 数据目录，默认项目 `data/` |

## 测试

```bash
cd backend && go test ./...
# 或从仓库根目录（包含 Go 与真实 worker 的集成测试）
pnpm test:backend
```

集成测试位于 `tests/backend.integration.mjs`，覆盖加密设置跨重启、旧配置迁移、
共享口令/用户名密码登录、viewer/editor RBAC、CSRF、审计日志、最后一个管理员保护、
worker 直连拒绝与明文密钥落盘检查。需要 Go 1.27.1 或启用自动工具链下载的 Go。
