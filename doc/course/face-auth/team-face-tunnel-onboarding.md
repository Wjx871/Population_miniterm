# 团队人脸推理服务接入

这是本地开发接入。推理服务仍绑定 Azure 主机的 `127.0.0.1:8870`，通过专用 SSH 账号转发到队友自己的 `127.0.0.1:18870`；Java、应用数据库及页面仍在各自的开发环境运行。服务器步骤须经 walker 批准后执行；本分支的限定实机结果见文末。不要用真实居民资料或未经批准的真人样本；账号授权不改变客户端资产、模型或样本的准入条件。

## Tailscale 访问授权

1. 队友在自己的设备上安装并登录 Tailscale，把实际登录账号告知 walker / Mabel。
2. **发送邀请前**，管理人在 **Access controls** 核对该账号最终生效的权限，只允许访问 Azure 主机 `100.105.79.96` 的 TCP `22`。单条 grant 示例：`src: ["<队友 Tailscale 登录邮箱>"]`、`dst: ["100.105.79.96"]`、`ip: ["tcp:22"]`。既有规则会叠加，窄规则不能抵消宽规则；若不能确认其他端口和设备都未向该账号开放，先不发送邀请。不开公网入口，也不直接开放 `8870`。[Tailscale grants 规则合并说明](https://tailscale.com/docs/features/access-control/grants/grants-explained)
3. 管理人在 **Machines** 只对目标 Azure 主机发单次 **Share** 邀请。队友用约定账号接受，管理人核对接收人；不要邀请队友加入整个 tailnet，也不分享其他设备、子网路由或出口节点。[Tailscale 设备共享说明](https://tailscale.com/docs/features/sharing)
4. 队友核对客户端显示的共享地址，再测试该地址的 TCP `22`。若因地址冲突显示的不是 `100.105.79.96`，请 walker 复核，不改用公网。网络通达后还须单独完成下面的 Ed25519 公钥授权。本方案使用系统 OpenSSH 的受限账号，不启用会接管私网 TCP `22` 的 [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh)。

## 队友首次授权

1. 在仓库根目录创建专用 Ed25519 密钥。已有专用密钥就复用，不覆盖。私钥留在本机，只把 `id_ed25519.pub` 发给 walker，并告知自己的团队标识（以 ASCII 小写字母开头，其后可用小写字母、数字、下划线或连字符，最多 32 字符）。

   Windows（PowerShell）：

   ```powershell
   New-Item -ItemType Directory -Force -Path 'tmp/ssh-yixun-face' | Out-Null
   ssh-keygen -t ed25519 -f 'tmp/ssh-yixun-face/id_ed25519'
   ```

   macOS：

   ```bash
   mkdir -p tmp/ssh-yixun-face
   chmod 700 tmp/ssh-yixun-face
   ssh-keygen -t ed25519 -f tmp/ssh-yixun-face/id_ed25519
   ```

   若私钥设置了口令，先在自己的 SSH agent 解锁这把专用密钥。启动脚本使用 `BatchMode=yes`，不会弹出交互式密码提示。

2. 将 walker 通过可信渠道返回的单行主机记录保存为 `tmp/ssh-yixun-face/known_hosts`。用下列命令核对指纹，确认与 walker 单独提供的已核验 Ed25519 指纹一致后再启动。不要盲信首次连接或把 `ssh-keyscan` 的输出当作授权。macOS 保存后执行 `chmod 600 tmp/ssh-yixun-face/id_ed25519 tmp/ssh-yixun-face/known_hosts`。

   ```text
   ssh-keygen -lf tmp/ssh-yixun-face/known_hosts -E sha256
   ```

   本次使用一条 `100.105.79.96 ssh-ed25519 <主机公钥主体>` 记录。启动器只使用记录里指定的地址，不会自动切到公网。

3. 继续使用自己的本地开发库。Windows 运行 `scripts\windows\start_all.bat` 或 `scripts\windows\start_backend.bat`，macOS 运行 `bash scripts/macos/start.sh`。原数据库配置保持原样；人脸业务需要本地开发库已具备 [后端交付指南](p2-d-backend-handoff.md) 所列迁移，启动脚本不会自行迁移。不要把本接入生成的本地模板密钥指向共享库。既有开发库中若已经有人脸模板，须保留与该库配套的原密钥再启用，不能生成一把新密钥试读。

macOS 已有旧 JAR 时，更新代码后先停止旧后端，首次运行新版用 `bash scripts/macos/start.sh --build` 重建 JAR。

### 首次启动时的本地密钥

- **已有库或恢复的库**：保留与该库配套的 `tmp/face-auth-local-keys.env`，或继续从原来的 `.env.local`（macOS）、`start.local.env` / `.env.backend`（Windows）或进程环境注入 `FACE_TEMPLATE_KEY_VERSION`、`FACE_TEMPLATE_MASTER_KEY`、`FACE_RATE_LIMIT_KEY`；如果原库使用 `FACE_TEMPLATE_PREVIOUS_KEYS`，照原方式保留。启动器不覆盖原文件或轮换密钥。若密钥缺失、配置不完整，或文件与启动配置不一致，只关闭人脸功能；请从原保管位置恢复密钥，不要为旧模板创建新密钥。
- **全新独立开发库**：确认库是新建的、没有从备份恢复、也没有既有模板，并已完成本地迁移后，仅在第一次启用时传 `FACE_AUTH_LOCAL_DB_FRESH=true`。启动器自动生成并持久化 `v1` 模板密钥和独立限频密钥到 `tmp/face-auth-local-keys.env`；后续直接启动，复用原值。不要把一次性确认长期写进启动配置。

Windows（PowerShell）：

```powershell
try {
    $env:FACE_AUTH_LOCAL_DB_FRESH = 'true'
    .\scripts\windows\start_backend.bat
} finally {
    Remove-Item Env:FACE_AUTH_LOCAL_DB_FRESH -ErrorAction SilentlyContinue
}
```

macOS：

```bash
FACE_AUTH_LOCAL_DB_FRESH=true bash scripts/macos/start.sh
```

本地密钥应与对应的开发库一起保管。令牌只经受限启动文件传入后端进程，不得复制到聊天、日志或开发配置。启动文件、日志和 SSH 凭据均在 Git 忽略目录下。

## walker / Mabel：待批准的一次性配置

确认目标是获准的 P2-C 主机、部署与模型清单就绪、且仍保有一个已验证的管理员会话。`init` 只读取现有 `azureuser` 所有、权限 `0600` 的 `.env.runtime`，不改其内容、所有权或权限。下面命令从已复核的仓库目录在目标主机上执行。若现有 sshd 配置含来源相关的 `Match`，还须按队友实际来源核验有效限制。环境变量使用目标主机 `hostname -I` 实际拥有的批准地址，公网 NAT 地址不是主机地址核验的替代。

```bash
tool=services/face-auth/deploy/p2-c/configure-face-tunnel.py
sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 "$tool" init
sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 "$tool" grant --member '<团队标识>' --public-key '<已核对的队友公钥文件>'
sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 "$tool" list
# 需要撤权时：
sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 "$tool" revoke --member '<团队标识>'
```

逐人核对收到的公钥指纹；从脚本的主机公钥回执提取 Ed25519 公钥主体，生成队友使用的单行 `known_hosts`，分别提供记录和指纹。不要给队友 walker 的私钥、管理员账号或运行令牌文件。`init` 同步推理令牌且保留已有成员；`grant` 与 `revoke` 只维护指定成员的新连接权限。离组时同时撤销 Tailscale 设备共享和该成员的 SSH 公钥授权。仅撤 SSH 公钥不会中止旧会话或使之前取得的令牌立即失效；若需要即时撤回，需另行批准并处理旧会话与令牌轮换。

## 降级与排障

| 现象 | 处理 |
| --- | --- |
| 未授权、缺公钥记录、主机身份不匹配 | 补齐专用密钥及已核验的主机记录；若指纹变更，请 walker 复核。 |
| 18870 被其他程序占用 | 先查明监听归属；启动器不会接管或停止其他程序。 |
| 隧道失败、健康或就绪探针失败 | 查看启动提示，核对已批准网络和服务状态。人脸能力保持关闭，原密码登录和业务继续启动。 |
| 需要结束本机人脸隧道 | Windows 可用 `powershell -NoProfile -File scripts/windows/stop-face-tunnel.ps1`；macOS 可用 `bash scripts/macos/stop.sh` 或只执行 `bash scripts/macos/start-face-tunnel.sh --stop`。只停本项目隧道不影响 Azure 容器或 VM。 |

推理协议和前端联调仍以 [P2-C 部署说明](../../../services/face-auth/deploy/p2-c/README.md)、[后端交付指南](p2-d-backend-handoff.md)和[冻结接口](../../api/face-auth-api.md)为准。

## 实机验收（2026-12-11）

执行版本：`bd0a50429f515718469a2f8194879471f0c88ca4`。仅用一次性公钥和合成验证；未启用摄像头、未做真人识别，不改变客户端资产和样本准入。

| 项目 | 实测结果 |
| --- | --- |
| Azure 受限账号 | 经 Tailscale 核对固定 Ed25519 主机指纹，从冻结版本初始化。重载后旧管理员会话保留，新管理员连接成功；按实际来源检查受限账号的有效 sshd 配置。原 `.env.runtime` 仍为 `azureuser:azureuser / 0600`。 |
| 正向连接 | Windows 启动器使用临时公钥取得格式正确的内部令牌（未输出）；确认本项目 SSH PID 独占 `127.0.0.1:18870`。带令牌健康与就绪分别为 `200 UP`、`200 READY`，无令牌健康为 `401`，诊断路由为 `404`。 |
| 负例 | 普通 Shell 和 `id` 均退出 `1`；尝试经本地转发连接远端 `127.0.0.1:22` 时，SSH 服务端返回 `administratively prohibited`，未收到目标服务数据。 |
| 启动器 | **正向自动启用未通过。** 在新的回环 MySQL 合成夹具中，原版 `start_backend.bat` 冷启动和使用已验证就绪的隧道启动各测一次，均给出通用降级提示；FAPI-01 返回 `200`，但 `faceServiceAvailable=false`、`canEnroll=false`。单独执行 PowerShell 隧道脚本通过，尚未定位 BAT 调用路径的失败原因。**撤权后的降级通过。** BAT 明确提示 SSH 取令牌失败、`FACE_AUTH_ENABLED=false`；`/api/health` 返回 `200`（数据库 `UP`），密码登录与 FAPI-01 均返回 `200`，人脸不可用，`18870` 未建立监听。本轮未向旧库写入或替换原密钥。 |
| 清场 | 独立运行 `stop-face-tunnel.ps1` 停掉项目隧道，另一回环监听和 Azure 容器未受影响。降级测试驱动重定向调用停机脚本曾报错，独立重跑退出 `0` 并复核无监听。临时公钥已撤销，成员列表复核通过，新的 SSH 认证被拒（退出 `255`）；测试密钥和运行文件已清理，测试 JVM/MySQL 退出。Azure 容器恢复原 `exited (0)`，`8870` 已释放；保留受限 SSH 配置，VM 未停机或改配。 |

本轮只读确认了目标 Tailscale 设备在线，且未启用 Tailscale SSH。**未发送共享邀请，也未修改 ACL。** 实际发放权限时，管理人仍须按上面的顺序核验收件账号的全部生效规则：只共享目标 Azure 节点的 TCP `22`，由队友确认收到目标地址后，再授予其自行生成的 Ed25519 公钥。收件方的实际访问范围留待首次发放时核验。

## 最终限定实机验收（2026-12-11）

执行版本：`fcf18608c748224c0eaf520db0a7bb96eaf99c83`。本节记录修复版的结果；上节保留上一轮的原始验收。仅使用回环合成开发库、合成账号和内存生成的 JPEG，没有使用摄像头或真人样本。

| 验收项 | 实测结果 |
| --- | --- |
| Windows BAT 冷启动 | 从本地 `18870` 无监听开始运行原版 `scripts/windows/start_backend.bat`，自动建立仅绑定 `127.0.0.1:18870` 的项目隧道。后端健康返回 `200`，数据库为 `UP`。 |
| Windows BAT 复用既有隧道 | 仅停止第一次启动的 Java，保留已就绪隧道，再运行同一 BAT。核对 SSH PID、进程创建时间和回环监听均未变化，第二次后端正常启动。 |
| FAPI-01 与密码登录 | 冷、热两轮中，密码登录和 `GET /api/me/face/status` 均返回 `200`，`faceServiceAvailable=true`、`canEnroll=true`。 |
| Java 到 Azure 正式推理 | FAPI-02 为合成账号签发一次性登记挑战；按服务端策略在内存中生成六帧无脸 JPEG，经 FAPI-03、Java 和 SSH 隧道发送至既有正式容器。实际返回 `422 NO_FACE`；隔离库核对挑战已消费，模板数为 0。此项证明推理链路通达。 |
| 清场 | 临时公钥已撤销，成员列表复核无遗留；本轮 Java、MySQL 和隧道已退出，临时文件已清理，`18870` 无监听。Azure 正式容器恢复原状态 `exited (0)`，远端 `8870` 已释放。现有受限 SSH 配置保留，未重新初始化；未修改其他访问规则或任何既有数据库与密钥。 |
