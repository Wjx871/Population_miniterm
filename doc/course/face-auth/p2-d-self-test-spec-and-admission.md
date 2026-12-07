# P2-D 单人自测规格与采集准入

**2026-12-07（北京时间）｜采集状态：`PENDING_PRE_CAPTURE_CONFIRMATION`。** P2-D 本轮只准备和离线校验工具。未开启真人采集、相机或服务，未连接 Azure、SSH 隧道或实际推理，未下载、读取或运行模型权重。离线断言只证明工具行为（E1，合成或替身）；法规核对、准入和冻结说明为 E0。真人 PoC-01/02 和 G1 仍 `BLOCKED`；正式进度保持 **12/28 PASS**，CP-11/CP-12 不因本轮转绿。

## 1. 冻结对象与本轮范围

- [当前机器可读规格 `spec_v2.json`](../../../services/face-auth/tools/p2_d_self_test/spec_v2.json)：`p2-d-self-test-spec-v2`，UTF-8、LF，**8747 字节**，SHA-256：`670b8590e535835a5a1d1a2a2f376bac8bb38c03a722a917b6e284fa93a96bd6`。v2 收紧执行范围、停止条件以及采集和时延的证据口径；不改模型、服务版本或识别门槛。
- [不可变历史规格 `spec_v1.json`](../../../services/face-auth/tools/p2_d_self_test/spec_v1.json)：`p2-d-self-test-spec-v1`，UTF-8、LF，**4708 字节**，SHA-256：`4f31f644d44ebb14e8ce58a424f04a66cecd6cb732d106a8cbd2ea6e3d78c52c`。两份规格各自按原始字节核验，由[目录级 `.gitattributes`](../../../services/face-auth/tools/p2_d_self_test/.gitattributes)锁定检出行尾为 LF，避免 Windows `core.autocrlf=true` 转换字节。v1 新增 111 项、全套 403 项的通过结果只属于历史轮次。
- 后续如获独立书面准入，P2-D 才可由一名成年开发者本人完成 PoC-01 的检测、质量、五点对齐与有限、归一化的 128 维特征链路；S1 校准实际左右方向，S2 仅做同人登记和 1:1 候选比较。S3–S5 是约定的错误或黑盒拒绝观察。P2-E 才设计独立 PAD（PoC-02）；P2-F 才做 Java、MySQL、Python 真实联调。这里没有 Java 实测签发、真实数据库或多人对照。
- 服务资产及使用限制沿用[模型资产清单](../../../services/face-auth/MODEL_ASSETS.md)、[P2-B.2 转换证据](p2-b2-conversion-evidence.md)及 [P2-C/P2-C.1 运行证据](p2-c-runtime-verification-evidence.md)。下列是 P2-C 的已验证身份，供另行获批的执行环境核对；本轮没有重验服务器或本机模型。版本固定为 bundle `r02-bundle-v1`、preprocess `r02-bgr112-sface-minifas80-v1`、policy `r02-policy-v1`。

| P2-C 原资产或镜像 | 字节 | SHA-256 或镜像 ID |
| --- | ---: | --- |
| `face_detection_yunet_2023mar.onnx` | 232589 | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `face_recognition_sface_2021dec.onnx` | 38696353 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |
| `minifasnet_v1se.onnx` | 1742705 | `6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5` |
| `minifasnet_v2.onnx` | 1743537 | `be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe` |
| P2-C 运行清单 `manifest.json`（云端实际文件） | 1708 | `02c5d967ad778bff03448a83fe688c8bfaed19527ef1a31dbfb9c93ac94335d5` |
| P2-C 正式镜像 | — | `sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d` |

## 2. S0–S6 冻结顺序

在 `services/face-auth` 运行 `python -B -m tools.p2_d_self_test.runner --verify-spec` 仅校验规格。后续真人流程由显式调用 Python API `run_interactive_session(...)` 进入，仍须满足第 4 节外部书面准入。非占位确认号和现场明确确认是软件前置条件，工具本身不能认定书面材料真实、完整或仍有效。后续输入限制：只接受预先确认路径的回环连接（`127.0.0.1` 或 `localhost`，缺省端口 18870），单次目标 6 帧（正脸、动作峰值、回正各 2 帧，目标间隔 500 ms），协议 3–8 帧；每帧 JPEG ≤640×480、≤204800 B，请求 ≤3145728 B。镜像预览只用于操作提示，提交帧不镜像。物理左、右以本人为参照，不能从合成测试或浏览器画面推断校准结果。

| `run_scope` | 有效范围（完成时均生成 S6） |
| --- | --- |
| `s0_s1`（交互默认） | S0、S1。 |
| `s0_s1_s2` | S0–S2。 |
| `poc01_core` | S0–S3，即 PoC-01 核心范围。 |
| `poc01_with_optional` | S0–S3；只有各自显式选择且书面获批，才追加 S4（`include_optional_s4=True`）或 S5（`include_optional_s5=True`）。S5 还须预登记获准的本人介质。S4、S5 均为初步观察，不能代替 PoC-02 的独立 PAD。 |

先运行较窄的获批范围。扩大前须复核已有脱敏报告：本轮 `status=COMPLETED` 且 `groups.S1.status=PASSED`，并已书面批准下一范围。停止、取消或失败时保留已经形成的脱敏记录；不能用扩大范围、重复运行或跳过硬停止来补齐结果。

| 组 | 经批准后的目的和判定 |
| --- | --- |
| S0 | 鉴权 `/internal/v1/health` 200 `UP`、`/internal/v1/ready` 200 `READY`，无令牌 `/internal/v1/health` 401。先核实真实数据路径和资产身份；探针或环境不符则停止。 |
| S1 | 先本人实际左转 `TURN_LEFT`，再右转 `TURN_RIGHT`，每方向计划 5 次；`yaw_sign_for_turn_left=1`。任一方向发生连续 3 次未通过，或本方向 5 次中少于 3 次通过，立即记 `STOPPED_DIRECTION_CALIBRATION_FAILURE`，不进 S2–S5。`failure_scope=FULL_PIPELINE_NOT_PASSED_NON_ATTRIBUTED_TO_YAW_SIGN` 表示整条链路未通过，回执不足以归因于 yaw 符号；不自动翻转、修改策略、调门槛或补测至通过。 |
| S2 | 登记 1 次；参考登记未通过时记 `STOPPED_REFERENCE_NOT_ACCEPTED` 并停止，不开始同人验证。正常光、暗光、侧光、眼镜变化各 2 次同人验证；眼镜不适用须在开采前声明。仅纳入有确认回执的试次；同人验证被服务拒绝（`GENUINE_REJECTED`），或服务通过但余弦低于冻结的 Java **候选**阈值 0.40（`BELOW_CANDIDATE_THRESHOLD`），均计为非预期。此阈值只用于工具对同一身份参考向量的候选判断；不代表 Java 实测或已签发会话。 |
| S3 | 无脸、低质、多脸预期分别 422 `NO_FACE`、`LOW_QUALITY`、`MULTI_FACE`；实际返回另一种有效视觉拒绝时，按真实 HTTP 状态和错误码单列记为 `VISUAL_REJECT_CODE_DIFF`，作为场景是否构造成功的观察，不据此认定安全失败。版本失配仍以 409 `VERSION_MISMATCH` 为预期。多脸只观察单独批准并登记的本人介质；缺条件记未运行，不得换第二人。出现任何非预期 `PASS` 立即硬停止。 |
| S4 | 选择并获批后，静止、反向、不回正尝试预期 422 `LIVENESS_FAILED`；按实际回执记录，合并失败码不能单独归因于动作、被动 PAD 或连续性。出现任何非预期 `PASS` 立即硬停止。 |
| S5 | 选择并获批后，打印介质和屏显介质仅在各自另有书面批准和登记编号时执行，未登记项不自动运行。符合契约的 `REJECT` 是预期黑盒拒绝，只标 `BLACKBOX_COMBINED_GATE_UNATTRIBUTED`，不代表独立 PAD 命中。出现任何非预期 `PASS` 时保留脱敏回执、立即硬停止并交复核，不调整门槛。 |
| S6 | 四组毫秒统计分别保留并采用 nearest-rank：有分析回执的采集持续时间 `capture_duration_ms`、相邻帧间隔 `frame_interval_ms`（两组均报 `n/min/p50/p95/max`）；服务判为 `PASS` 的 HTTP RTT `http_pass_latency`、服务 `elapsedMs` 的 `service_pass_latency`（两组均报 `n/p50/p95/max`）。失败、取消、跳过分别记录，n=0 不报百分位或准确率。人工逐项核查相机/浏览器无导出、本地未留临时图和原响应、无云端上传暂存、日志无图像/向量/凭据、无可写层残余或崩溃转储，并留脱敏销毁记录。未检查的项目不能填通过。 |

S3、S4、S5 的非预期通过统一记 `STOPPED_UNEXPECTED_PASS_ON_REJECT_CASE`。脱敏报告的 `flow_completed` 只表示已跑完获批流程，`results_as_expected` 还要求 `unexpected_count=0`。按 `unexpected_summary` 找到具体偏差，不把完成状态当成识别、活体或安全验收通过。

未来记录仅表示 `subjects_count=1`、`impostor_tested=false`、`independent_pad_evaluated=false`。同一人的多试次不等于独立参与者；不填写异人 FMR/FAR、独立 APCER/BPCER、生产准确度、总体交互时延或端到端认证指标，不用 P2-C 合成拒绝补真人结果。

## 3. 适用性核对（法规原文核对日：2026-12-07）

1. **处理依据及主体。** [《个人信息保护法》](https://www.cac.gov.cn/2021-08/20/c_1631050028355286.htm) 第 13 条要求适用的合法依据；第 28–30 条把生物识别纳入敏感个人信息，要求特定目的、充分必要性、严格保护，并按适用规则取得单独同意（法定情形书面取得）、告知额外的必要性和权益影响。拟走同意路径时，由负责方事前完成告知、自由明确的单独同意及便利撤回；如拟援引第 13 条其他依据或法定例外，须由负责方逐项书面认定。按第 55–56 条，处理敏感信息、委托/对外提供与出境等依其各自情形事前做个人信息保护影响评估（PIA）并记录目的/方式、风险、保护措施；适用时评估报告和处理记录的至少三年保留与原图/向量的最短保留分别管理。第 72 条仅排除自然人因个人或家庭事务处理个人信息的情形；课程用途、本人独测、本人持设备或本人同意均不能单独证明该例外。应按谁决定目的和方式识别实际处理者（第 73 条）；学校/院系、学生团队或受托方角色、权限由事实和书面授权确定。
2. **人脸识别应用特别规则。** [《人脸识别技术应用安全管理办法》](https://www.cac.gov.cn/2025-03/21/c_1744174262156096.htm) 自 2025-06-01 施行。第 2 条的境内研发、算法训练例外只关系到本办法是否适用；真实 1:1 功能 PoC 须依实际目的、控制人、场所、使用及数据流认定，课程研发标签不能直接适用该例外，更不能免除《个人信息保护法》。若本办法适用，第 4 条要求充分必要和最小影响，第 5–6 条要求显著告知及同意路径上的自愿单独同意、便捷撤回，第 8 条原则要求在人脸识别设备内存储且不得经互联网对外传输，例外为法律或行政法规另有规定，或取得个人单独同意；保存采用必要最短期限（法律、行政法规另有规定的除外）。临时内存、HTTPS 或 SSH 都不能替代传输条件。第 9 条要求事前 PIA、记录并至少保存三年，目的/方式改变或重大安全事件须重评。第 10 条规定有等效替代时不得把人脸作为唯一验证方式，拒用时应提供合理、便捷替代；本项目保留密码和等价课程方式。第 15 条是存储达到 10 万人的该类应用备案触发（达量后 30 个工作日内），与出境安全评估阈值、伦理审查和其他备案分开；不能凭单人小试给实际处理者认定全面免备案。
3. **内地 → 香港真人数据仍 `BLOCKED`。** 探针接入本地回环并不能证明推理在内地；隧道的最终主机、远程可访问地点、转委托、回传、日志、快照、诊断和备份都须查明。从内地向香港提供可识别人脸帧、可核验向量/模板或可关联资料，按实际流向评审；伪名、可解密密文、只在内存不改变这个判断。《个人信息保护法》第 38–40 条要求依法选择出境路径并保障接收方保护水平，按第 39 条向个人专门告知接收方及权利行使等事项、取得出境单独同意，按第 40 条核对关基和法定本地化、评估要求；第 55–56 条的事前 PIA 另行落实。
4. **出境数量不能作为一人豁免。** 依据 [《促进和规范数据跨境流动规定》](https://www.cac.gov.cn/2024-03/22/c_1712776611775634.htm) 第 3 条，学术合作数据不含个人信息或重要数据才可免第 3 条列明的三项机制；第 5 条仅在满足其具体事实时适用，第 5 条第（四）项的非关基、不满 10 万人规则排除敏感个人信息，且第 5 条个人信息不包括重要数据。在未证适用第 3–6 条例外时，第 7 条要求关基运营者提供个人信息或重要数据，或非关基处理者提供重要数据、当年累计至少 100 万人非敏感个人信息或至少 1 万人敏感个人信息时走安全评估；第 8 条要求非关基且未触发评估、当年累计 10 万至不足 100 万人非敏感个人信息，或确有出境敏感信息、人数不足 1 万人时走标准合同或个人信息保护认证。**不得将非商业课程用途、本人同意或个人客观上无法办理标准合同备案直接等同于法律豁免。** 如个人无法走适用机制，应保持阻塞，交由有权主体审查境内隔离路线或依法办理，而不能自行出境。按实际处理者自当年 1 月 1 日起累计，以自然人为口径，不能按本次人数、课题、帧或请求拆分。即使个案依法免三项机制，依第 10–11 条仍须履行适用的告知、单独同意、PIA 及数据保护等义务。
5. **香港侧评价独立。** [香港《个人资料（私隐）条例》Cap. 486](https://www.elegislation.gov.hk/hk/cap486) 的保障资料原则（DPP）仍须评估，包括收集目的与必要性、保存、用途限制、安全及数据处理者监督。[香港私隐专员公署的跨境指引](https://www.pcpd.org.hk/english/resources_centre/publications/files/guidance_model_contractual_clauses.pdf)和[公署关于香港向境外提供资料的意见第 23 段](https://www.pcpd.org.hk/english/enforcement/response/files/ERP.pdf#page=12)均载，第 33 条关于从香港向外转移的限制尚未生效；该状态不放行内地向香港提供，也不免除香港侧已适用的责任。具体云与跨境尽调承接 [P2-B 样本治理 §4](p2-b-sample-governance-plan.md)，本轮没有办理任一跨境手续或核实租户真实流向。
6. **学校/课程科技伦理。** 依[科技部等《科技伦理审查办法（试行）》](https://www.most.gov.cn/xxgk/xinxifenlei/fdzdgknr/fgzc/gfxwj/gfxwj2023/202310/t20231008_188309.html)第 2、4 条，涉及以人为研究参与者或利用个人信息的科技活动及高校责任须按实际情况审核。[工信部等《人工智能科技伦理审查与服务办法（试行）》](https://www.miit.gov.cn/jgsj/kjs/wjfb/art/2026/art_2995f16b28504ddcbb604e918eb15759.html)的[正文和专家复核清单](https://www.miit.gov.cn/cms_files/filemanager/1226211233/attach/20263/a532ba50febb46c9b5424d436e63de81.pdf)进一步规定境内人工智能科技活动、单位责任和程序（第 2、9、12 条）；第 19–20 条的简易程序仍是审查。由有权校方/责任主体据本校制度及实际活动确认适用、审查路径、是否触发专家复核或登记；清单之外不能反推无需单位审查，一人自行测试也不能代学校认定免审。

## 4. 采集前独立放行记录（空白；不上仓填写）

| 必须具备的书面项目 | 本轮状态 / 现场待填 |
| --- | --- |
| 确认具体目的、为何需真人、单人身份/资格（仅执行者本人、不含旁观者），指定实际处理者、委托关系、联系与撤回受理渠道 | 待定：方案版本____；责任主体____；受理渠道____ |
| 处理者及有权校方人员确定合法依据、告知及单独同意方案、PIA、伦理审查或专家复核/登记的适用情况，必要材料须先齐备 | 待确认文书、编号及有效期____；同意凭证单存____ |
| 教师核对课程范围与权限；walker 单独复核书面结论、批准路径、版本、设备、场地、S1/S2 规则、异常停止及负责人，给出明确确认编号 | 待教师____；walker____；编号____；时间____ |
| 核对采集端、回环之后的最终分析地点、操作者、受托/日志/备份及出域情况；批准在获准隔离 CPU 环境，模型只读，开发机不下载或运行权重 | 待核环境____；实际数据图编号____；识别路径____；跨境仍 `BLOCKED` |
| 审核有效证据、预登记光照场景及眼镜不适用项、凭据来源及秘密输出禁止、临时存储/崩溃转储、释放与销毁；执行者在相机启动前再次明确确认 | 场景确认____；保留/销毁到期____；现场确认____ |

任一项缺失、范围改变、处理地点不能核实、未明确同意/撤回或相机可能采到旁人，停止采集和发送；重新审查需要改变的内容。软件确认参数、令牌、回环监听和历史 P2-C `READY` 都不代替放行。第二人、真实居民资料/证照与五个候选公开集（LFW、CelebA-Spoof、CASIA-FASD、OULU-NPU、Replay-Attack）继续 `BLOCKED`，不因本人自测审批而放开。

## 5. 内存、证据和本人介质例外

正常结束、取消、超时和异常均释放帧缓冲、向量变量及采集/预览句柄，S2 登记向量仅供当前会话内同人比较。释放引用或关闭窗口不能保证擦净 Python、OpenCV、原生运行时、驱动、系统分页及转储中的副本。获批环境开采前核查分页/转储、同步/缓存、录屏和自动备份策略及批准的保护措施；结束后依 S6 核查，发现可能残留则停止、隔离并按责任主体规则处理。相机帧、请求体、原响应、明文向量、照片/视频、账号凭据不能进入仓库、报告、普通日志、聊天、遥测、快照或同步目录；脱敏报告仅留允许的编号、分类、计数、同人余弦标量、时延与结论。法定 PIA 与操作记录如适用由责任主体隔离保留，审批和同意凭证也分开保管。

**本人介质例外申请（保持空白、默认未批准）**：申请编号____；适用场景 S3／S5____；介质类别（打印／屏显）与登记编号____；为何即时处理不能实现该场景____；仅为本人素材及权利核查____；掌管人/位置/访问权限____；最少副本、加密与关闭备份/同步/打印暂存的办法____；使用和销毁截止____；责任主体/教师意见____；walker 放行____；执行者单独确认____。不为填齐结果制作介质，不保留或复制可带走的样本。仅批准介质限该场景一次使用，结束或撤回即停止并销毁物理件或擦除电子件、核查相关暂存/可控副本；无法核实销毁则标未完成，停止复用并交责任主体处置。

以下是私下保管的**空白模板**，按行登记，未运行不得填删除通过。仓库内只保留此空表。

| 介质或数据项 | 登记 ID / 批准号 / 位置或持有人 | 预计最短保留 / 截止 | 实际释放或销毁方式、时间 | 核查范围 / 残余与处置期限 | 经办 / 复核 / 回执号 |
| --- | --- | --- | --- | --- | --- |
| 会话帧、临时向量、采集/预览句柄（默认仅内存） | ____ | 会话所需；取消或结束即释放 | ____ | ____ | ____ |
| 获准本人打印介质及打印暂存 | ____ | 使用后立即销毁 | ____ | ____ | ____ |
| 获准本人屏显介质及其受控副本 | ____ | 使用后立即擦除 | ____ | ____ | ____ |
| PIA/合规凭证/脱敏操作记录（单独受控保管） | ____ | 适用法定期限及审批期限____ | ____ | ____ | ____ |

## 6. 本轮离线验证（E0/E1）

在 `services/face-auth` 使用仓库外现有环境 `D:/CodexTemp/yixun-r01-a5a62e3/venv/Scripts/python.exe`，未安装依赖。下表的 `python` 均指该解释器。

| 实际命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `python -B -m tools.p2_d_self_test.runner --verify-spec` | 0 | v2 原始字节散列匹配，v1 原始字节未改变，准入仍待确认 |
| `python -B -m pytest -q -p no:cacheprovider tools/p2_d_self_test` | 0 | P2-D 定向回归 135 通过，0 失败、0 跳过 |
| `python -B -m pytest -q -p no:cacheprovider tests tools/p2_b2_convert/test_legacy_audit.py tools/p2_c_runtime tools/p2_d_self_test` | 0 | 全套 427 通过，0 失败、0 跳过；既有 Starlette 弃用提示 1 条 |

v2 校验覆盖 LF 原始字节冻结、四种范围及显式可选组、S1 的顺序及硬停止、S2 的同人候选统计、S3 的实际视觉拒绝码、S3–S5 的非预期通过硬停止、S6 四组分离计时、报告脱敏与隐藏凭据输入。HTTP 回归仅使用本机回环替身。尚无真人采集、方向、真机预览、云端会话、独立 PAD 或真实 Java 签发验证。

## 7. 获批后执行手册：Windows PowerShell 5.1

**当前不得执行。** 本节不是放行记录。下列 Azure 示例仅适用于第 4 节针对本次路线、固定主机、操作人、时间窗、运行范围、探针及远端容器启停明确授权，且真实数据处理地点、获准路径（包括是否出境）和责任主体均已书面核准的情况。第 3 节所述现有内地 → 香港真人数据路径仍为 `BLOCKED`；不能因本地回环、历史验证成功或持有令牌而执行。境内替代路线须独立审查并使用相应手册。除明确批准的容器短时启停、隧道与测试外均为只读；不修改主机密钥记录、运行配置、令牌、云网络、模型或清单。

在专用的 Windows PowerShell 5.1 控制台使用获准的项目副本和已有 Python 环境。确认无录屏、转录、调试或输入监控。既有服务令牌配置保持原位；只由获准操作者从获准凭据渠道取得，在 Python API 内的隐藏提示键入。禁止通过终端历史、命令行参数、PowerShell 环境或变量、脚本/临时文件、剪贴板、报告、日志、聊天和标准输出传递或记录令牌。无法确认不回显时停止。以下代码块依次在同一专用控制台执行。

### 7.1 固定主机密钥与本地端口

```powershell
if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
    throw 'Require Windows PowerShell 5.1'
}
$ErrorActionPreference = 'Stop'
$p2dHost = '20.247.49.90'
$p2dTarget = 'azureuser@' + $p2dHost
$p2dSsh = (Get-Command ssh.exe -CommandType Application).Source
$p2dKeygen = (Get-Command ssh-keygen.exe -CommandType Application).Source
$p2dKey = Join-Path $env:USERPROFILE '.ssh\yixun_azure_ed25519'
$p2dKnown = Join-Path $env:USERPROFILE '.ssh\known_hosts'
$p2dFingerprint = 'SHA256:Ap0EyLD8gSqbjC6f/bBFvLrOSzG4L1+VMMnK5YvR978'
if (!(Test-Path -LiteralPath $p2dKey -PathType Leaf) -or !(Test-Path -LiteralPath $p2dKnown -PathType Leaf)) {
    throw 'Missing approved SSH identity or known_hosts'
}
$p2dFound = @(& $p2dKeygen -F $p2dHost -f $p2dKnown)
if ($LASTEXITCODE -ne 0) { throw 'Host key not found' }
$p2dEd = @($p2dFound | Where-Object { $_ -cmatch '^\S+\s+ssh-ed25519\s+\S+(?:\s|$)' })
if ($p2dEd.Count -ne 1) { throw 'Require exactly one approved Ed25519 host key' }
$p2dKeyLine = @($p2dEd | & $p2dKeygen -l -f - -E sha256)
if ($LASTEXITCODE -ne 0 -or $p2dKeyLine.Count -ne 1 -or ($p2dKeyLine[0] -split '\s+')[1] -cne $p2dFingerprint) {
    throw 'Ed25519 fingerprint mismatch'
}
$p2dStrict = @('-F', 'NUL', '-p', '22', '-T', '-i', $p2dKey,
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'GlobalKnownHostsFile=NUL',
    '-o', ('UserKnownHostsFile=' + $p2dKnown), '-o', 'UpdateHostKeys=no', '-o', 'ConnectTimeout=10')
function Invoke-P2DRemote([string]$CommandText) {
    $CommandText | & $p2dSsh @p2dStrict $p2dTarget 'sed ''s/\r$//'' | bash -s'
    if ($LASTEXITCODE -ne 0) { throw 'P2-D remote check failed' }
}
function Get-P2DLocalListener {
    Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -eq 18870 }
}
if (@(Get-P2DLocalListener).Count -ne 0) { throw 'Local TCP 18870 occupied; leave it alone' }
```

密钥、账户或验证有变化时停止并交负责人核查。不使用 `ssh-keyscan` 直接建立信任，也不接受交互式新增钥匙。完成本节验证后才可执行后续远端命令。

### 7.2 远端只读预检与资产校验

远端只读取元数据、校验散列；模型和清单不复制到 Windows。仅接受既有容器 `yixun-face-auth-p2-c`，核对镜像、模型只读挂载、资源和端口；非回环 TCP 监听只能是 22。出现额外容器、模型、监听或散列不符时，停止并报告。记录输出的容器 ID 和状态，后续只操作这一 ID。

```powershell
$p2dPreflight = @'
set -euo pipefail
name=yixun-face-auth-p2-c
image=sha256:54d47d0d6ff95f1a9277114ab3f4545b1e69a55761eba903079fa3c3f31e594d
test "$(docker ps -a --format '{{.Names}}')" = "$name"
cid="$(docker inspect --format '{{.Id}}' "$name")"
state="$(docker inspect --format '{{.State.Status}}' "$cid")"
case "$state" in created|exited|running) ;; *) exit 1 ;; esac
test "$(docker inspect --format '{{.Image}}' "$cid")" = "$image"
test "$(docker inspect --format '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.PidsLimit}}' "$cid")" = '10001:10001 true 2000000000 1610612736 1610612736 128'
test "$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}} {{.State.OOMKilled}}' "$cid")" = 'no false'
test "$(docker inspect --format '{{json .HostConfig.CapDrop}}' "$cid")" = '["ALL"]'
test "$(docker inspect --format '{{json .HostConfig.SecurityOpt}}' "$cid")" = '["no-new-privileges:true"]'
test "$(docker inspect --format '{{json .Config.Cmd}}' "$cid")" = '["uvicorn","app.main:app","--host","0.0.0.0","--port","8870","--workers","1","--no-access-log"]'
test "$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$cid")" = '{"8870/tcp":[{"HostIp":"127.0.0.1","HostPort":"8870"}]}'
test "$(docker inspect --format '{{range .Mounts}}{{.Type}} {{.Source}} {{.Destination}} {{.RW}};{{end}}' "$cid")" = 'bind /opt/yixun/face-auth/models /models false;'
tmpopts="$(docker inspect --format '{{index .HostConfig.Tmpfs "/tmp"}}' "$cid")"
for opt in rw noexec nosuid nodev size=32m; do
    case ",$tmpopts," in *",$opt,"*) ;; *) exit 1 ;; esac
done
layer="$(docker diff "$cid")"
test -z "$layer"
listeners="$(ss -H -ltn)"
printf '%s\n' "$listeners" | awk 'NF && $4 !~ /^127\./ && $4 !~ /^\[::1\]:/ { if ($4 !~ /:22$/) bad=1; else ssh=1 } END { exit(bad || !ssh) }'
printf '%s\n' "$listeners" | awk -v running="$state" '$4 ~ /:8870$/ { if ($4 != "127.0.0.1:8870") bad=1; found++ } END { exit(bad || (running=="running" ? found!=1 : found!=0)) }'
cd /opt/yixun/face-auth/models
test "$(find . -mindepth 1 -maxdepth 1 -printf . | wc -c)" -eq 5
while read -r size digest file; do
    test -f "$file"
    test ! -L "$file"
    test "$(stat -c '%u:%g %a %s' -- "$file")" = "0:0 644 $size"
    printf '%s  %s\n' "$digest" "$file" | sha256sum -c --status -
done <<'ASSETS'
232589 8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4 face_detection_yunet_2023mar.onnx
38696353 0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79 face_recognition_sface_2021dec.onnx
1742705 6be38f400148acbdcab7dd8f0bea0896f109421104b1c8cb50b4afd4d01397e5 minifasnet_v1se.onnx
1743537 be6bcfaf3761382444f15cde7a8291692be51d63a24f85c0d02ee27857bde7fe minifasnet_v2.onnx
1708 02c5d967ad778bff03448a83fe688c8bfaed19527ef1a31dbfb9c93ac94335d5 manifest.json
ASSETS
printf '%s %s\n' "$cid" "$state"
'@
$p2dBefore = @(Invoke-P2DRemote $p2dPreflight)
if ($p2dBefore.Count -ne 1 -or !($p2dBefore[0] -cmatch '^([0-9a-f]{64}) (created|exited|running)$')) {
    throw 'Unexpected preflight receipt'
}
$p2dContainer = $Matches[1]
$p2dBeforeState = $Matches[2]
$p2dBefore[0]
```

### 7.3 经授权启用、运行与收尾

确认本次使用、收尾停止均已书面授权，且容器无其他会话在用。预检已运行则沿用；未运行只允许 `docker start` 已核验的同一容器。用固定的 `127.0.0.1:18870 → 127.0.0.1:8870` 开一次隧道，记录 `Start-Process -PassThru` 返回的唯一 SSH 进程，核对监听地址和所属 PID 后才可启动 Python。S0 在同一回环验证无令牌 401、鉴权 200 `UP`、200 `READY`；三项均符合才可开相机。禁止在浏览器、PowerShell 或 curl 中带令牌探测。

下例仅运行书面批准的默认范围 `s0_s1`。扩大范围须按§2在执行前明确选定，并分别确认场景/介质审批。将 `$p2dServiceDir` 和 `$p2dPython` 指向获准路径。Python 必须在真实控制台进入交互：先输入审批编号，再使用 API 内部无回显 `getpass`。报告路径只允许仓库外、单独受控、非同步目录的新 JSON。

```powershell
$p2dServiceDir = 'D:\学习用\大二下\小学期\services\face-auth'
$p2dPython = 'D:\CodexTemp\yixun-r01-a5a62e3\venv\Scripts\python.exe'
if (!(Test-Path -LiteralPath $p2dServiceDir -PathType Container) -or !(Test-Path -LiteralPath $p2dPython -PathType Leaf)) {
    throw 'Approved checkout or Python interpreter missing'
}
if (Test-Path Env:FACE_AUTH_SELF_TEST_TOKEN) { throw 'Use a new console without a pre-injected token' }
$p2dRun = @'
import sys
import warnings
from getpass import GetPassWarning
from pathlib import Path
from tools.p2_d_self_test.runner import run_interactive_session

warnings.filterwarnings('error', category=GetPassWarning)
if not sys.stdin.isatty() or not sys.stderr.isatty():
    raise SystemExit('P2-D requires an interactive console')
try:
    confirmation = input('Approved written confirmation ID: ').strip()
    report = Path(input('New JSON path in the approved private directory: ').strip()).resolve()
    repo = Path.cwd().resolve().parents[1]
    if report.suffix.lower() != '.json' or repo == report or repo in report.parents or not report.parent.is_dir() or report.exists():
        raise SystemExit('P2-D report path is not authorized')
    receipt = run_interactive_session(confirmation, report_path=report, run_scope='s0_s1')
    if receipt.get('status') != 'COMPLETED':
        raise SystemExit('P2-D stopped; review only the sanitized receipt')
except (Exception, KeyboardInterrupt):
    raise SystemExit('P2-D stopped; review only the sanitized receipt') from None
'@
$p2dTunnel = $null
$p2dCleanup = $false
try {
    $p2dCheck = @(Invoke-P2DRemote $p2dPreflight)
    if ($p2dCheck.Count -ne 1 -or $p2dCheck[0] -cne "$p2dContainer $p2dBeforeState") {
        throw 'Container changed after preflight'
    }
    $p2dCleanup = $true
    if ($p2dBeforeState -ne 'running') {
        $p2dStart = "set -euo pipefail" + [char]10 + "docker start '$p2dContainer' >/dev/null"
        Invoke-P2DRemote $p2dStart
    }
    $p2dCheck = @(Invoke-P2DRemote $p2dPreflight)
    if ($p2dCheck.Count -ne 1 -or $p2dCheck[0] -cne "$p2dContainer running") {
        throw 'Expected container is not running on the approved port'
    }
    if (@(Get-P2DLocalListener).Count -ne 0) { throw 'Local TCP 18870 occupied' }
    $p2dTunnelArgs = @($p2dStrict + @('-o', 'ExitOnForwardFailure=yes', '-N', '-L',
        '127.0.0.1:18870:127.0.0.1:8870', $p2dTarget))
    $p2dTunnelCmdLine = ($p2dTunnelArgs | ForEach-Object { '"{0}"' -f $_ }) -join ' '
    $p2dTunnel = Start-Process -FilePath $p2dSsh -ArgumentList $p2dTunnelCmdLine -WindowStyle Hidden -PassThru
    for ($p2dTry = 0; $p2dTry -lt 40 -and @(Get-P2DLocalListener).Count -eq 0; $p2dTry++) {
        $p2dTunnel.Refresh()
        if ($p2dTunnel.HasExited) { throw 'Tunnel exited' }
        Start-Sleep -Milliseconds 250
    }
    $p2dListener = @(Get-P2DLocalListener)
    if ($p2dListener.Count -ne 1 -or $p2dListener[0].LocalAddress -cne '127.0.0.1' -or
        $p2dListener[0].OwningProcess -ne $p2dTunnel.Id) {
        throw 'Unexpected tunnel listener or owner'
    }
    Push-Location -LiteralPath $p2dServiceDir
    try {
        & $p2dPython -B -m tools.p2_d_self_test.runner --verify-spec
        if ($LASTEXITCODE -ne 0) { throw 'Spec verification failed' }
        & $p2dPython -B -c $p2dRun
        if ($LASTEXITCODE -ne 0) { throw 'Interactive process stopped' }
    } finally {
        Pop-Location
    }
} finally {
    try {
        if ($null -ne $p2dTunnel) {
            $p2dTunnel.Refresh()
            if (!$p2dTunnel.HasExited) {
                Stop-Process -InputObject $p2dTunnel
                if (!$p2dTunnel.WaitForExit(5000)) { throw 'SSH tunnel process did not exit' }
            }
        }
        if (@(Get-P2DLocalListener).Count -ne 0) { throw 'Local TCP 18870 is still listening' }
    } finally {
        if ($p2dCleanup) {
            $p2dStopAudit = @'
set -euo pipefail
name=yixun-face-auth-p2-c
cid=__CONFIRMED_CONTAINER_ID__
test "$(docker inspect --format '{{.Id}}' "$name")" = "$cid"
state="$(docker inspect --format '{{.State.Status}}' "$cid")"
tmp_ok=1
if [ "$state" = running ]; then
    if ! docker exec "$cid" /opt/venv/bin/python -B -c 'from pathlib import Path; raise SystemExit(int(any(Path("/tmp").iterdir())))' >/dev/null 2>&1; then
        tmp_ok=0
    fi
    docker stop "$cid" >/dev/null
else
    tmp_ok=0
fi
test "$(docker inspect --format '{{.State.Running}}' "$cid")" = false
layer="$(docker diff "$cid")"
test -z "$layer"
docker logs "$cid" 2>&1 | python3 -B -c '
import re, sys
raw = sys.stdin.buffer.read()
allowed = rb"(?:Started server process \[\d+\]|Waiting for application startup\.|Application startup complete\.|Uvicorn running on http://0\.0\.0\.0:8870 \(Press CTRL\+C to quit\)|Shutting down|Waiting for application shutdown\.|Application shutdown complete\.|Finished server process \[\d+\])"
lines = raw.splitlines()
if not lines or any(not re.fullmatch(rb"INFO:\s+" + allowed, line) for line in lines):
    raise SystemExit("P2-D log audit requires private review")
print("P2-D log format checks passed")
'
test "$tmp_ok" -eq 1
printf '%s\n' 'P2-D container stopped; no writable layer or tmp entries'
'@
            try {
                Invoke-P2DRemote ($p2dStopAudit.Replace('__CONFIRMED_CONTAINER_ID__', $p2dContainer))
            } finally {
                $p2dAfter = @(Invoke-P2DRemote $p2dPreflight)
                if ($p2dAfter.Count -ne 1 -or $p2dAfter[0] -cnotmatch "^$p2dContainer (created|exited)$") {
                    throw 'Final container, assets, or listeners require review'
                }
            }
        }
    }
}
```

结束后退出专用 Python 进程和控制台，确认无残留采集进程、预览或原始数据，只保留经核查的脱敏报告和第 5 节回执。命令只验证明示条件，仍须按 S6 手工复核宿主上传暂存、崩溃转储、浏览器/相机导出、本地临时文件和介质销毁。日志有非允许行时，由授权方在原环境中私下复核，不将原行复制到输出或报告。若断线或控制台退出使收尾中断，按原授权重做§7.1，只核对同一容器和监听；确认仍在运行时才停止已登记的容器 ID。不按名称批量结束 SSH，不移除容器、不撤销部署，也不把未查项目标为通过。
