@echo off
setlocal
cd /d "%~dp0"
where python >nul 2>&1
if not errorlevel 1 (
  python -c "import sys; sys.exit(not ((3,9) <= sys.version_info[:2] <= (3,12)))" >nul 2>&1
  if not errorlevel 1 goto python
)
where uv >nul 2>&1
if not errorlevel 1 (
  uv run --no-project --python 3.11 start.py %*
  goto done
)
where py >nul 2>&1
if not errorlevel 1 (
  py -3.11 start.py %*
  goto done
)
echo Install Python 3.11 x64 or uv, then run start.cmd again.
pause
exit /b 1
:python
python start.py %*
:done
if errorlevel 1 (
  echo Setup or startup failed. Check the network and the message above.
  pause
  exit /b 1
)
