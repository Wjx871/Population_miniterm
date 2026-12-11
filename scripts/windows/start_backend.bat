@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1
title 人口数据库管理系统 - 后端启动

REM ============================================================
REM  人口数据库管理系统（Population Miniterm）后端一键启动
REM  - 检查 Java 17+ / Maven Wrapper
REM  - 加载项目根目录 start.local.env（不覆盖外部已设环境变量）
REM  - 默认 MySQL: localhost:3306/population_miniterm
REM  - 默认端口: 8080（可通过 SERVER_PORT 修改）
REM ============================================================

set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..\..") do set "ROOT_DIR=%%~fI"

echo.
echo ============================================================
echo   人口数据库管理系统 - 后端一键启动
echo ============================================================
echo   项目根目录 : %ROOT_DIR%
echo ============================================================
echo.

cd /d "%ROOT_DIR%"

REM ---------- 1. 检查 mvnw.cmd ----------
if not exist "%ROOT_DIR%\mvnw.cmd" (
    echo [错误] 未找到 mvnw.cmd，请确认仓库内容完整。
    goto :fail
)

REM ---------- 2. 检查 Java ----------
where java >nul 2>&1
if errorlevel 1 (
    echo [错误] 未找到 java。请安装 JDK 17+ 并加入 PATH。
    echo        下载: https://adoptium.net/
    goto :fail
)

REM 打印 java -version 第一行
for /f "tokens=*" %%v in ('java -version 2^>^&1') do (
    echo [信息] %%v
    goto :java_version_printed
)
:java_version_printed

REM ---------- 3. 加载本地 env 文件（勿提交密码） ----------
REM 加载优先级：
REM   1) 当前进程已设置的变量（最高，不覆盖）
REM   2) start.local.env（推荐）
REM   3) .env.backend（备选）
REM   4) 脚本默认值（最低，后续设置）
REM 注意：此处不开启 EnableDelayedExpansion，避免配置值中的 ! 被错误解析
if exist "%ROOT_DIR%\start.local.env" (
    echo [信息] 加载 start.local.env ...
    for /f "usebackq tokens=1,* delims== eol=#" %%a in ("%ROOT_DIR%\start.local.env") do (
        if not "%%a"=="" (
            if not defined %%a set "%%a=%%b"
        )
    )
) else if exist "%ROOT_DIR%\.env.backend" (
    echo [信息] 加载 .env.backend ...
    for /f "usebackq tokens=1,* delims== eol=#" %%a in ("%ROOT_DIR%\.env.backend") do (
        if not "%%a"=="" (
            if not defined %%a set "%%a=%%b"
        )
    )
) else (
    echo [提示] 未找到 start.local.env 或 .env.backend。
    echo        若 MySQL 有密码，请先:
    echo          copy config\start.local.env.example start.local.env
    echo          编辑 start.local.env 填写 DB_PASSWORD
    echo.
)

REM ---------- 4. 默认环境变量（仅设置未定义的变量） ----------
if not defined DB_USERNAME set "DB_USERNAME=root"
if not defined DB_PASSWORD set "DB_PASSWORD="
if not defined DB_URL set "DB_URL=jdbc:mysql://localhost:3306/population_miniterm?useUnicode=true&characterEncoding=UTF-8&connectionCollation=utf8mb4_unicode_ci&serverTimezone=Asia/Shanghai"
if not defined SERVER_PORT set "SERVER_PORT=8080"
if not defined JWT_SECRET set "JWT_SECRET=local-development-jwt-secret-change-before-production-2026"
if not defined JWT_EXPIRE_MINUTES set "JWT_EXPIRE_MINUTES=120"

REM env 加载完成后再开启延迟展开，避免配置值中的 ! 被错误解析
setlocal EnableDelayedExpansion

REM ---------- 5. 校验 JDK 版本 >= 17 ----------
set "JAVA_MAJOR="
for /f "tokens=3" %%v in ('java -version 2^>^&1 ^| findstr /i "version"') do (
    set "JAVA_VER_RAW=%%v"
)

if defined JAVA_VER_RAW (
    REM 去掉引号（JAVA_VER_RAW 类似 "17.0.1" 或 "1.8.0_301"）
    set "JAVA_VER_CLEAN=!JAVA_VER_RAW:"=!"
    REM 取第一个点前的数字
    for /f "tokens=1 delims=." %%v in ("!JAVA_VER_CLEAN!") do set "JAVA_MAJOR=%%v"
    REM 旧版 JDK 格式 1.8，取第二段作为主版本号
    if "!JAVA_MAJOR!"=="1" (
        for /f "tokens=2 delims=." %%v in ("!JAVA_VER_CLEAN!") do set "JAVA_MAJOR=%%v"
    )
)

if not defined JAVA_MAJOR (
    echo [警告] 无法解析 JDK 版本，跳过版本校验。
) else if !JAVA_MAJOR! LSS 17 (
    echo [错误] JDK 版本过低: !JAVA_MAJOR!，需要 17 或更高。
    echo        请安装 JDK 17+，下载: https://adoptium.net/
    goto :fail
) else (
    echo [信息] JDK 主版本: !JAVA_MAJOR!  ^(^>= 17，符合要求^)
)

REM ---------- 6. 密码警告 ----------
if "!DB_PASSWORD!"=="" (
    echo [警告] DB_PASSWORD 为空。
    echo        若 MySQL root 有密码，后端将无法连接数据库。
    echo        请任选其一：
    echo          A. 创建 start.local.env  ^(示例见 config\start.local.env.example^)
    echo          B. 启动前执行: set DB_PASSWORD=你的密码
    echo.
)

REM ---------- 7. 输出配置信息（不输出密码和密钥） ----------
echo [信息] DB_USERNAME = !DB_USERNAME!
echo [信息] DB_URL      = !DB_URL!
echo [信息] SERVER_PORT = !SERVER_PORT!
echo [信息] JWT 过期    = !JWT_EXPIRE_MINUTES! 分钟
echo.
echo [信息] 后端地址: http://127.0.0.1:!SERVER_PORT!
echo [INFO] Press Ctrl+C to stop the backend.
echo ============================================================
echo.

REM ---------- 8. Avoid starting a second backend on an occupied port ----------
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%check_backend_health.ps1" -BackendBaseUrl "http://127.0.0.1:!SERVER_PORT!" -TimeoutSeconds 2 -Quiet >nul 2>&1
if not errorlevel 1 (
    echo [INFO] Backend is already running at http://127.0.0.1:!SERVER_PORT!
    exit /b 0
)

powershell -NoProfile -Command "if (@(Get-NetTCPConnection -LocalPort !SERVER_PORT! -State Listen -ErrorAction SilentlyContinue).Count -gt 0) { exit 0 } else { exit 1 }" >nul 2>&1
if not errorlevel 1 (
    echo [ERROR] Port !SERVER_PORT! is occupied by another process.
    echo         Stop that process or configure a different SERVER_PORT before starting the backend.
    goto :fail
)

REM ---------- 9. Prepare optional face tunnel and start Spring Boot ----------
REM Default to password-only mode even if PowerShell cannot prepare the tunnel.
set "FACE_AUTH_ENABLED=false"
set "FACE_AUTH_SERVICE_AVAILABLE=false"
if not exist "%SCRIPT_DIR%start-face-tunnel.ps1" goto :start_without_face
where powershell >nul 2>&1
if errorlevel 1 goto :start_without_face
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%start-face-tunnel.ps1" -LaunchBackend
set "EXIT_CODE=%errorlevel%"
goto :backend_exited

:start_without_face
echo [face-tunnel] Launcher unavailable; continuing with password login.
call "%ROOT_DIR%\mvnw.cmd" spring-boot:run "-Dspring-boot.run.jvmArguments=-Djdk.httpclient.disableRetryConnect=true"
set "EXIT_CODE=%errorlevel%"

:backend_exited

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] Backend exited with code %EXIT_CODE%.
    echo        Common causes: MySQL unavailable, incorrect DB password, missing schema, or unsupported JDK.
    goto :fail_with_code
)

exit /b 0

:fail
echo.
pause
exit /b 1

:fail_with_code
echo.
pause
exit /b %EXIT_CODE%
