@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo [1/2] กำลังสร้าง Python Virtual Environment และติดตั้ง Flask...
    python -m venv .venv
    .venv\Scripts\python.exe -m pip install -r requirements.txt
)

echo [2/2] กำลังเปิดเซิร์ฟเวอร์ Kru Narin Cash...
.venv\Scripts\python.exe app.py
pause
