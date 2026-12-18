@echo off
rem ==========================================================================
rem  start.bat - run the NRLDC portal on this Windows machine
rem
rem    start.bat          backend + Vite dev server   http://localhost:5173
rem    start.bat built    build the frontend, backend serves it
rem                                                    http://localhost:8102
rem    start.bat check    run the checks only, start nothing
rem
rem  Before starting it:
rem    - checks Node.js and server\.env
rem    - starts PostgreSQL if nothing answers on PGHOST:PGPORT, using the
rem      pg_ctl in PG_BIN and the data folder in PG_DATA (defaults below;
rem      set them in your environment if yours live elsewhere)
rem    - reinstalls packages (npm ci) when a package-lock.json has changed
rem    - migrates the database when the schema is out of date (keeps data)
rem
rem  It never wipes the database. fresh-start.bat does that.
rem  stop.bat stops the portal and PostgreSQL again.
rem ==========================================================================
setlocal EnableExtensions
title NRLDC Portal (local)
cd /d "%~dp0"

if not defined PG_BIN  set "PG_BIN=D:\pgsql\pgsql\bin"
if not defined PG_DATA set "PG_DATA=D:\pgsql\data"

set "MODE=%~1"
if "%MODE%"=="" set "MODE=dev"
if /i "%MODE%"=="dev"   goto :mode_ok
if /i "%MODE%"=="built" goto :mode_ok
if /i "%MODE%"=="check" goto :mode_ok
echo Unknown option "%~1". Use:  start.bat  ^|  start.bat built  ^|  start.bat check
goto :fail
:mode_ok

echo ==============================================================
echo    NRLDC SCHEDULE DISCREPANCY PORTAL - local  [%MODE%]
echo ==============================================================

rem --- 1. Node.js -----------------------------------------------------------
echo.
echo [1/5] Node.js
where node >nul 2>&1 || (echo   X Node.js is not installed. Install Node.js 20 LTS from nodejs.org & goto :fail)
for /f "tokens=1 delims=v." %%v in ('node -v') do set "NODE_MAJOR=%%v"
if %NODE_MAJOR% LSS 20 (echo   X Node.js 20 or newer is needed. & goto :fail)
for /f %%v in ('node -v') do echo   OK Node.js %%v

rem --- 2. Configuration -----------------------------------------------------
echo.
echo [2/5] Configuration
if exist "server\.env" goto :env_ok
if not exist "server\.env.example" (echo   X server\.env is missing. & goto :fail)
copy /y "server\.env.example" "server\.env" >nul
echo   ! Created server\.env from server\.env.example.
echo     Set PGPASSWORD and SESSION_SECRET in it, then run start.bat again.
goto :fail
:env_ok
set "PGHOST=localhost"
set "PGPORT=5432"
set "PGDATABASE=nrldc_db"
set "PORT=8102"
set "SESSION_SECRET="
for /f "usebackq eol=# tokens=1,* delims==" %%A in ("server\.env") do (
  if /i "%%A"=="PGHOST"         set "PGHOST=%%B"
  if /i "%%A"=="PGPORT"         set "PGPORT=%%B"
  if /i "%%A"=="PGDATABASE"     set "PGDATABASE=%%B"
  if /i "%%A"=="PORT"           set "PORT=%%B"
  if /i "%%A"=="SESSION_SECRET" set "SESSION_SECRET=%%B"
)
echo   OK server\.env  - database %PGDATABASE% on %PGHOST%:%PGPORT%, portal port %PORT%
if not defined SESSION_SECRET echo   ! SESSION_SECRET is not set: everyone is signed out at each restart.

rem --- 3. PostgreSQL ------------------------------------------------------
echo.
echo [3/5] PostgreSQL
call :pg_up
if not errorlevel 1 (echo   OK PostgreSQL is running on %PGHOST%:%PGPORT% & goto :pg_ok)
if /i not "%PGHOST%"=="localhost" if not "%PGHOST%"=="127.0.0.1" (echo   X Nothing answers on %PGHOST%:%PGPORT%, and it is not this machine. & goto :fail)
if not exist "%PG_BIN%\pg_ctl.exe" for /f "delims=" %%p in ('where pg_ctl 2^>nul') do set "PG_BIN=%%~dpp"
if not exist "%PG_BIN%\pg_ctl.exe" (echo   X PostgreSQL is not running and pg_ctl.exe was not found. Set PG_BIN. & goto :fail)
if not exist "%PG_DATA%\PG_VERSION" (echo   X PG_DATA=%PG_DATA% is not a PostgreSQL data folder. Set PG_DATA. & goto :fail)
echo   Starting PostgreSQL from %PG_DATA% ...
rem Its own minimised window, so Ctrl+C here stops the portal but not the database.
start "NRLDC PostgreSQL" /min "%PG_BIN%\pg_ctl.exe" -D "%PG_DATA%" -l "%PG_DATA%\..\postgres.log" start
for /l %%i in (1,1,30) do (
  call :pg_up
  if not errorlevel 1 goto :pg_started
  ping -n 2 127.0.0.1 >nul
)
echo   X PostgreSQL did not start within 30 seconds. See %PG_DATA%\..\postgres.log
goto :fail
:pg_started
echo   OK PostgreSQL started - log: %PG_DATA%\..\postgres.log
:pg_ok

rem --- 4. Packages and database schema --------------------------------------
echo.
echo [4/5] Packages and database
call :deps "." "frontend" || goto :fail
call :deps "server" "backend" || goto :fail

pushd server
node -e "require('dotenv').config();require('./schemaCheck').checkSchema().then(function(s){process.exit(s.ok?0:(s.fresh?2:1))},function(e){console.error('    '+(e.message||e.code||e));process.exit(3)})"
set "SCHEMA=%errorlevel%"
popd
if "%SCHEMA%"=="0" (echo   OK Database schema is up to date & goto :schema_ok)
if "%SCHEMA%"=="2" (echo   X Database %PGDATABASE% is empty. Run fresh-start.bat to create it. & goto :fail)
if not "%SCHEMA%"=="1" (echo   X Could not read database %PGDATABASE%. Check PGUSER and PGPASSWORD in server\.env. & goto :fail)
echo   Schema is out of date - migrating, data is kept...
pushd server
node migrate.js
set "MIGRATED=%errorlevel%"
popd
if not "%MIGRATED%"=="0" (echo   X Migration failed. & goto :fail)
:schema_ok

if /i "%MODE%"=="check" (echo. & echo Checks passed. Run start.bat to launch. & goto :done)

rem --- 5. Launch -------------------------------------------------------------
echo.
echo [5/5] Starting
call :port_free %PORT% || goto :fail
if /i "%MODE%"=="built" goto :launch_built

call :port_free 5173 || goto :fail
set "URL=http://localhost:5173"
call :banner
start "" /b cmd /c "ping -n 9 127.0.0.1 >nul & start %URL%"
call npm run dev:all
goto :done

:launch_built
echo   Building the frontend...
call npm run build || (echo   X Build failed. & goto :fail)
set "URL=http://localhost:%PORT%"
call :banner
start "" /b cmd /c "ping -n 6 127.0.0.1 >nul & start %URL%"
pushd server
node index.js
popd
goto :done

rem ==========================================================================
:banner
echo.
echo   Portal : %URL%
echo   Sign in with your local account. The old shared Password@123 is refused;
echo   to give an account a one-off password:
echo       node server\scripts\set-password.js ^<username^>
echo.
echo   Ctrl+C stops the portal. PostgreSQL keeps running in its own window;
echo   stop.bat stops both.
echo.
exit /b 0

:pg_up
node -e "require('net').connect(%PGPORT%,'%PGHOST%').on('connect',function(){process.exit(0)}).on('error',function(){process.exit(1)})"
exit /b %errorlevel%

:port_free
netstat -ano | findstr /c:":%~1 " | findstr LISTENING >nul
if errorlevel 1 exit /b 0
echo   X Port %~1 is already in use - is the portal already running?
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /c:":%~1 " ^| findstr LISTENING') do (echo     held by PID %%p - stop it with:  taskkill /PID %%p /F & goto :port_busy)
:port_busy
exit /b 1

:deps
rem npm ci when node_modules is missing or older than package-lock.json
pushd "%~1"
node -e "var f=require('fs');try{process.exit(f.statSync('package-lock.json').mtimeMs>f.statSync('node_modules/.package-lock.json').mtimeMs?1:0)}catch(e){process.exit(1)}"
if not errorlevel 1 (echo   OK %~2 packages are current & popd & exit /b 0)
echo   Installing %~2 packages - npm ci ...
call npm ci --no-audit --no-fund
if errorlevel 1 (echo   X npm ci failed for the %~2. & popd & exit /b 1)
popd
exit /b 0

:fail
echo.
pause
endlocal
exit /b 1

:done
endlocal
exit /b 0
