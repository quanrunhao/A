@echo off
chcp 65001 >nul
set PYTHONIOENCODING=utf-8
cd /d %~dp0
call venv\Scripts\activate
echo [1/3] checking for updates...
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -Uri https://raw.githubusercontent.com/quanrunhao/A/main/looplab/pc/server.py -OutFile server.py.new; Move-Item -Force server.py.new server.py; Write-Host updated } catch { Write-Host 'update skipped (offline?)' }"
echo [2/3] checking packages...
pip install -q fastapi uvicorn "qrcode[pil]"
echo [3/3] starting...
python server.py
pause
