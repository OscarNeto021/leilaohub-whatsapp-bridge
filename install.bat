@echo off
setlocal
title LeilaoHub WhatsApp - Instalador
color 0A
echo.
echo  ========================================
echo    LeilaoHub WhatsApp - Instalacao
echo  ========================================
echo.

:: Pega o diretorio onde este .bat esta — funciona em qualquer PC
set "INSTALL_DIR=%~dp0"
:: Remove a barra final
if "%INSTALL_DIR:~-1%"=="\" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"
echo  Pasta de instalacao: %INSTALL_DIR%
echo.

:: 1) Verifica Node.js
where node >nul 2>nul
if %errorlevel% neq 0 (
    echo  Node.js nao encontrado. Baixando v22 LTS...
    echo.
    curl -L -o "%TEMP%\node_installer.msi" "https://nodejs.org/dist/v22.17.0/node-v22.17.0-x64.msi"
    if %errorlevel% neq 0 (
        echo  ERRO ao baixar Node.js. Verifique a internet.
        pause
        exit /b 1
    )
    echo  Instalando Node.js (pode pedir permissao de admin)...
    msiexec /i "%TEMP%\node_installer.msi" /qn
    del "%TEMP%\node_installer.msi"
    :: Atualiza PATH na sessao atual
    set "PATH=%PATH%;C:\Program Files\nodejs"
    echo  Node.js instalado!
) else (
    echo  Node.js ja instalado.
)

echo.
echo  Instalando dependencias (1-3 minutos)...
cd /d "%INSTALL_DIR%"
call npm install --silent
if %errorlevel% neq 0 (
    echo  ERRO ao instalar dependencias.
    pause
    exit /b 1
)

echo.
echo  Configurando inicio automatico com o Windows...

:: Cria VBS que roda o servidor em background (sem janela preta)
set "VBS_PATH=%APPDATA%\LeilaoHubWhatsApp.vbs"
echo Set WshShell = CreateObject("WScript.Shell") > "%VBS_PATH%"
echo WshShell.Run "cmd /c cd /d ""%INSTALL_DIR%"" ^&^& node server.js", 0, False >> "%VBS_PATH%"

:: Adiciona ao Startup do Windows
copy "%VBS_PATH%" "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\LeilaoHubWhatsApp.vbs" >nul

echo.
echo  ========================================
echo    INSTALACAO CONCLUIDA!
echo  ========================================
echo.
echo  O WhatsApp LeilaoHub vai iniciar
echo  automaticamente quando ligar o PC.
echo.
echo  Iniciando o servico agora...
echo.

:: Inicia o servidor em background
cd /d "%INSTALL_DIR%"
start "" /MIN cmd /c "node server.js"

:: Espera 8s o servidor subir
timeout /t 8 /nobreak >nul

:: Abre a tela de pareamento
echo  Abrindo tela de pareamento no navegador...
start http://localhost:3333/pair

echo.
echo  ========================================
echo  PROXIMOS PASSOS:
echo  ========================================
echo  1. Digite o numero do WhatsApp (ex: 5521999999999)
echo  2. Clique em Gerar
echo  3. No celular: WhatsApp ^> Aparelhos conectados
echo                ^> Conectar com numero de telefone
echo  4. Digite o codigo de 8 letras que apareceu na tela
echo.
echo  Pronto! O servico fica rodando em background.
echo.
pause
