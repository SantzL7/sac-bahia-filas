@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\iniciar.ps1" %*
set "SAC_EXIT=%ERRORLEVEL%"
echo.
if not "%SAC_EXIT%"=="0" echo Nao foi possivel iniciar. Confira a mensagem acima.
pause
exit /b %SAC_EXIT%
