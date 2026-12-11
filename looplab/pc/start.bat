@echo off
chcp 65001 >nul
set PYTHONIOENCODING=utf-8
cd /d %~dp0
call venv\Scripts\activate
echo [1/3] checking for updates...
curl.exe -sSfL --max-time 20 -o server.py.new https://raw.githubusercontent.com/quanrunhao/A/main/looplab/pc/server.py
if exist server.py.new (
  move /y server.py.new server.py >nul
  echo updated
) else (
  echo update skipped
)
echo [2/3] checking packages...
pip install -q fastapi uvicorn "qrcode[pil]" torchsde sentencepiece
echo [3/3] starting...
python server.py
pause
