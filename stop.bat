@echo off
rem ==========================================================================
rem  stop.bat - stop what start.bat started on this Windows machine
rem
rem    stop.bat          stop the portal and the local PostgreSQL
rem    stop.bat portal   stop the portal only, leave PostgreSQL running
rem
rem  The portal is found by the ports it listens on (PORT from server\.env,
rem  and 5173 for the Vite dev server). Only a Node.js process is stopped
rem  there; anything else holding those ports is left alone.
rem  PostgreSQL is shut down cleanly with pg_ctl (PG_BIN / PG_DATA, defaults
rem  as in start.bat), and only when PGHOST is this machine.
rem ==========================================================================
setlocal EnableExtensions
cd /d "%~dp0"

if not defined PG_BIN  set "PG_BIN=D:\pgsql\pgsql\bin"
if not defined PG_DATA set "PG_DATA=D:\pgsql\data"

set "MODE=%~1"
if "%MODE%"=="" set "MODE=all"
if /i "%MODE%"=="all"    goto :mode_ok
if /i "%MODE%"=="portal" goto :mode_ok
echo Unknown option "%~1". Use:  stop.bat  ^|  stop.bat portal
exit /b 1
:mode_ok

set "PGHOST=localhost"
set "PORT=8102"
if exist "server\.env" for /f "usebackq eol=# tokens=1,* delims==" %%A in ("server\.env") do (
  if /i "%%A"=="PGHOST" set "PGHOST=%%B"
  if /i "%%A"=="PORT"   set "PORT=%%B"
)

echo Stopping the NRLDC portal...
set "STOPPED=0"
call :stop_port %PORT% "backend"
call :stop_port 5173 "Vite dev server"
if "%STOPPED%"=="0" echo   - The portal was not running.

if /i "%MODE%"=="portal" goto :done

echo.
echo Stopping PostgreSQL...
if /i not "%PGHOST%"=="localhost" if not "%PGHOST%"=="127.0.0.1" (echo   - PGHOST is %PGHOST%, not this machine: left alone. & goto :done)
if not exist "%PG_BIN%\pg_ctl.exe" for /f "delims=" %%p in ('where pg_ctl 2^>nul') do set "PG_BIN=%%~dpp"
if not exist "%PG_BIN%\pg_ctl.exe" (echo   X pg_ctl.exe was not found. Set PG_BIN. & goto :done)
"%PG_BIN%\pg_ctl.exe" -D "%PG_DATA%" status >nul 2>&1
if errorlevel 1 (echo   - PostgreSQL was not running. & goto :done)
"%PG_BIN%\pg_ctl.exe" -D "%PG_DATA%" -m fast -w stop >nul
if errorlevel 1 (echo   X PostgreSQL did not stop. See %PG_DATA%\..\postgres.log & goto :done)
echo   OK PostgreSQL stopped.

:done
echo.
endlocal
exit /b 0

rem ==========================================================================
:stop_port
rem Every process listening on port %1, IPv4 and IPv6.
set "LAST_PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /c:":%~1 " ^| findstr LISTENING') do call :stop_pid %%p %1 %2
exit /b 0

:stop_pid
rem The same PID shows once per address family; handle it once.
if "%~1"=="%LAST_PID%" exit /b 0
set "LAST_PID=%~1"
tasklist /FI "PID eq %~1" /NH 2>nul | findstr /i "node.exe" >nul
if errorlevel 1 (echo   ! Port %~2 is held by PID %~1, which is not Node.js: left alone. & exit /b 0)
taskkill /PID %~1 /T /F >nul 2>&1
if errorlevel 1 (echo   X Could not stop PID %~1 on port %~2. & exit /b 0)
echo   OK Stopped the %~3 on port %~2  - PID %~1
set "STOPPED=1"
exit /b 0
