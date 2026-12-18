@echo off
cd /d "%~dp0"
python trainer.py %*
if errorlevel 1 pause
