# 队友 Agent 初始化提示词（公网受限 SSH 隧道版）

把下面代码块整段发给队友，队友转交自己的本地 Agent 执行。known_hosts 记录与指纹由 walker 通过可信渠道单独提供，不要让队友用 ssh-keyscan 自行采集。

```text
你负责帮我完成邑循团队人脸推理服务的首次接入初始化。背景：推理服务在 Azure 主机
20.247.49.90 的 127.0.0.1:8870，只通过专用受限 SSH 账号 yixun-face-tunnel
转发到我本机 127.0.0.1:18870。不需要安装 Tailscale，不要尝试直连 8870，
不要索要或使用任何管理员账号、私钥或推理令牌。

项目仓库：Wjx871/Population_miniterm，分支
personal/walker/face-auth/team-service-access（已验收版本
df66e8e1c254d58589489e2dc8b71217c83fb05b）。先拉取/切换到该分支，
阅读 doc/course/face-auth/team-face-tunnel-onboarding.md 中
「队友首次授权」与本地密钥相关章节，再按下面步骤执行；
与本文冲突时以仓库文档为准，但主机地址以本文的公网地址为准。

1. 在仓库根目录生成专用 Ed25519 密钥（已有专用密钥就复用，绝不覆盖）：
   Windows PowerShell:
     New-Item -ItemType Directory -Force -Path 'tmp/ssh-yixun-face' | Out-Null
     ssh-keygen -t ed25519 -f 'tmp/ssh-yixun-face/id_ed25519'
   macOS:
     mkdir -p tmp/ssh-yixun-face && chmod 700 tmp/ssh-yixun-face
     ssh-keygen -t ed25519 -f tmp/ssh-yixun-face/id_ed25519
   私钥只留在本机，任何情况下不发送、不上传、不贴到聊天里。

2. 把 walker 提供的单行主机记录原样保存为 tmp/ssh-yixun-face/known_hosts，
   记录应以 20.247.49.90 开头。然后运行：
     ssh-keygen -lf tmp/ssh-yixun-face/known_hosts -E sha256
   核对指纹与 walker 单独提供的已核验指纹完全一致：
     SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978
   不一致就停下报告，不要连接，不要用 ssh-keyscan 重新采集或改记录。
   macOS 另执行 chmod 600 tmp/ssh-yixun-face/id_ed25519 tmp/ssh-yixun-face/known_hosts。

3. 把 tmp/ssh-yixun-face/id_ed25519.pub 的完整一行内容和我的团队标识
   （ASCII 小写字母开头，其后小写字母/数字/下划线/连字符，最多 32 字符）
   整理成一段可直接转发给 walker 的文本，并同时给出该公钥的指纹
   （ssh-keygen -lf tmp/ssh-yixun-face/id_ed25519.pub）。
   然后停下等我确认 walker 已完成授权，不要反复尝试连接。

4. 我确认授权后，正常启动项目：Windows 运行 scripts\windows\start_backend.bat
   （或 start_all.bat），macOS 运行 bash scripts/macos/start.sh。
   启动器会自动建立隧道。本地开发库与模板密钥按仓库文档处理：
   已有库保留原密钥文件，绝不生成新密钥试读旧模板；
   全新独立库才按文档在首次启用时传 FACE_AUTH_LOCAL_DB_FRESH=true。
   不要把本地模板密钥指向共享库，不要用真实居民资料或未经批准的真人样本。

5. 验证并汇报：后端健康、登录与 GET /api/me/face/status 正常，
   faceServiceAvailable=true。若隧道或健康探针失败，贴出启动提示原文，
   核对 18870 是否被其他程序占用（不要接管或停止其他程序），
   不要改 known_hosts、不要换主机地址、不要绕过主机身份校验。
```

## 队友公钥授权流程（walker / Mabel 侧）

1. 队友按提示词生成专用密钥，把 `id_ed25519.pub` 完整一行、团队标识、公钥指纹发给 walker。
2. walker 核对指纹与队友当面/可信渠道确认一致后，在 VM 上用已部署工具授权（不手工改 authorized_keys）：
   `sudo env YIXUN_FACE_EXPECTED_IP=100.105.79.96 python3 services/face-auth/deploy/p2-c/configure-face-tunnel.py grant --member '<团队标识>' --public-key '<队友公钥文件>'`
   （EXPECTED_IP 须是主机 `hostname -I` 实际拥有的地址。2026-12-11 实测注意：VM 上工具只剩 Trash 下两份副本，sha256 与验收分支 df66e8e 版一致，可用其一；且 VM 重启后 /run/sshd 运行目录不存在会使工具的 sshd -t 校验失败，grant 前先 `sudo install -d -m 755 -o root -g root /run/sshd` 再执行。）
3. `list` 复核成员列表，把 known_hosts 单行记录与指纹分别发给队友，通知其启动验证。
4. 离组/撤权：同工具 `revoke --member '<团队标识>'`，再 `list` 复核。注意仅撤公钥不中止旧会话、不使已取得令牌立即失效；需即时撤回时另行处理旧会话与令牌轮换。
