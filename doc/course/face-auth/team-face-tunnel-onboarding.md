# 团队人脸推理服务接入

这是本地开发接入。推理服务仍绑定 Azure 主机的 `127.0.0.1:8870`，通过专用 SSH 账号转发到队友自己的 `127.0.0.1:18870`；Java、应用数据库及页面仍在各自的开发环境运行。本指南的服务器步骤需要 walker 批准后在 Azure 上另行执行，本轮仅做离线验证。不要用真实居民资料或未经批准的真人样本；账号授权不改变客户端资产、模型或样本的准入条件。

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

   该文件恰有一条记录，格式为 `<批准的 IP> ssh-ed25519 <主机公钥主体>`。优先使用 Tailscale `100.105.79.96`；没有私网且确需从公网接入时，须先经 walker 批准后才改成 `20.247.49.90` 的记录。启动器只使用记录里指定的地址，不会自动切到公网；公网方案也不开放推理端口。

3. 继续使用自己的本地开发库。Windows 运行 `scripts\windows\start_all.bat` 或 `scripts\windows\start_backend.bat`，macOS 运行 `bash scripts/macos/start.sh`。原数据库配置保持原样；人脸业务需要本地开发库已具备 [后端交付指南](p2-d-backend-handoff.md) 所列迁移，启动脚本不会自行迁移。不要把本接入生成的本地模板密钥指向共享库。既有开发库中若已经有人脸模板，须保留与该库配套的原密钥再启用，不能生成一把新密钥试读。

首次成功准备时，`tmp/face-auth-local-keys.env` 生成并保存本机模板密钥和限频密钥，后续启动复用。它应与本地开发库一起保管；停止隧道、重启或重新授权均不需要删除它。令牌由专用 SSH 命令获取，只在受限启动交接文件和后端进程环境中使用，不得复制到聊天、日志、`.env.local` 或团队资料。运行文件、日志、密钥文件及 SSH 凭据均在 Git 忽略目录下。

## walker / Mabel：待批准的一次性配置

确认目标是获准的 P2-C 主机、部署与模型清单就绪、且仍保有一个已验证的管理员会话。下面命令从已复核的仓库目录在目标主机上执行。若现有 sshd 配置含来源相关的 `Match`，还须按队友实际来源核验有效限制。环境变量使用目标主机 `hostname -I` 实际拥有的批准地址，公网 NAT 地址不是主机地址核验的替代。

```bash
tool=services/face-auth/deploy/p2-c/configure-face-tunnel.py
sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 "$tool" init
sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 "$tool" grant --member '<团队标识>' --public-key '<已核对的队友公钥文件>'
sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 "$tool" list
# 需要撤权时：
sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 "$tool" revoke --member '<团队标识>'
```

逐人核对收到的公钥指纹；从脚本的主机公钥回执提取 Ed25519 公钥主体，生成队友使用的单行 `known_hosts`，分别提供记录和指纹。不要给队友 walker 的私钥、管理员账号或运行令牌文件。`init` 同步推理令牌且保留已有成员；`grant` 与 `revoke` 只维护指定成员的新连接权限。撤权后已有 SSH 会话或之前取得的令牌不会立即失效；若需要即时撤回，需另行批准并处理旧会话与令牌轮换。

## 降级与排障

| 现象 | 处理 |
| --- | --- |
| 未授权、缺公钥记录、主机身份不匹配 | 补齐专用密钥及已核验的主机记录；若指纹变更，请 walker 复核。 |
| 18870 被其他程序占用 | 先查明监听归属；启动器不会接管或停止其他程序。 |
| 隧道失败、健康或就绪探针失败 | 查看启动提示，核对已批准网络和服务状态。人脸能力保持关闭，原密码登录和业务继续启动。 |
| 需要结束本机人脸隧道 | Windows 可用 `powershell -NoProfile -File scripts/windows/stop-face-tunnel.ps1`；macOS 可用 `bash scripts/macos/stop.sh` 或只执行 `bash scripts/macos/start-face-tunnel.sh --stop`。只停本项目隧道不影响 Azure 容器或 VM。 |

推理协议和前端联调仍以 [P2-C 部署说明](../../../services/face-auth/deploy/p2-c/README.md)、[后端交付指南](p2-d-backend-handoff.md)和[冻结接口](../../api/face-auth-api.md)为准。
