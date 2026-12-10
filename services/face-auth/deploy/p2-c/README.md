# P2-C 推理服务部署

本目录只包含隔离部署定义。香港测试主机只承载已复核的四模型与合成测试；真人数据、Java 端启用和公网服务不在本轮范围。

1. 在获准云端独立构建目录仅放置 Dockerfile.runtime、冻结的 app/、既有 requirements-prod-verify.lock 与从 P2-B.2 已核验生产 wheelhouse 得到的 wheelhouse/。不把 models/、日志、令牌或仓库其他内容用作构建上下文。
2. 先核对已缓存基础镜像的固定摘要、锁文件和应用文件；使用本地离线依赖构建。独立镜像审计时不挂模型、不设令牌，核对 UID/GID、唯一 21 项分发包、CPU 原生库和应用导入。Dockerfile 丢弃 ORT wheel 中可能包含的演示 ONNX，保留其锁定运行时。
3. 部署前确认 models/ 仅有四份已复核的模型与从冻结模板派生的云端运行清单，固定权限为 root:root、0644，目录 root:root、0755；严禁把真实运行清单放入仓库。仅在云端部署目录以 0600 创建 .env.runtime，保存独立随机 FACE_AUTH_INTERNAL_TOKEN；不要在终端、Docker 配置转储或运行日志中打印。
4. 到获准部署目录执行 Compose。镜像变量填入已通过审计的本地镜像标识；若使用本地标签，启动前后都用镜像 ID 核对。Compose 的 config -q 只校验，不渲染包含秘密的配置。

```sh
docker build --pull=false --platform linux/amd64 --network=none -f Dockerfile.runtime -t yixun-face-auth:p2-c .
# 审计通过后，在 /opt/yixun/face-auth/deploy/p2-c：
export P2C_RUNTIME_IMAGE=yixun-face-auth:p2-c
docker image inspect --format '{{.Id}}' "$P2C_RUNTIME_IMAGE"
docker compose -f docker-compose.yml config -q
docker compose -f docker-compose.yml up -d --pull never --no-build
docker inspect --format '{{.Image}}' yixun-face-auth-p2-c
```

`ulimits.core` 将容器进程的 core 软、硬限额均设为 `0`（`0:0`）。修改 Compose 不会改变已存在容器，普通 stop/start 不会应用新限额；须另获批准后按新定义停机重建。验收时同时核对 Docker 的 `HostConfig.Ulimits` 与实际运行 PID 的 `/proc/<pid>/limits`，并检查宿主转储策略。Linux 的 `kernel.core_pattern` 如为管道，内核会忽略 `RLIMIT_CORE`；仅凭容器限额不能证明不会转储。重建、只读取证及回滚顺序见 [R08-C 实机准入 SOP](../../../../doc/course/face-auth/r08-c-dump-hardening-plan.md)。

端口只绑定云端宿主的 `127.0.0.1:8870`。以下为 walker 个人 Windows 接入示例，从仓库根运行。辅助脚本默认选 Tailscale 私网，复用已核验的 Ed25519 主机记录并保持严格校验；获准时可按 [P2-OPS.1 接入手册](../../../../doc/course/face-auth/p2-d4-diagnostics-sop.md#walker-个人-windows-接入p2-ops1) 显式回退至公网。探针同分析服务一样需要令牌；无令牌返回 401 可核实隧道连通，授权 /health 和 /ready 实测在云端读取本地 0600 凭证完成。结束隧道后不保留本地监听。

```powershell
$p2cUser = Read-Host 'Azure SSH 用户名'
$p2cConnection = & .\scripts\windows\get-walker-azure-ssh.ps1 -UserName $p2cUser
$p2cSsh = $p2cConnection.Options
& $p2cConnection.Ssh @p2cSsh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18870:127.0.0.1:8870 $p2cConnection.Target
```

测试和核查只输出脱敏回执；禁止对正式容器做含环境变量的全量 inspect、展示 Compose 渲染配置、记录请求体或记录模型输出向量。临时故障容器使用独立路径和回环端口；正式 models/ 挂载始终为只读。
