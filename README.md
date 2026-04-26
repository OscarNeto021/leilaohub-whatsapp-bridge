# LeilaoHub WhatsApp Bridge

Servico Node.js que conecta um numero de WhatsApp ao site LeilaoHub (https://leilaohub-production.up.railway.app/) usando Baileys.

## Instalacao rapida (Windows)

1. Instale [Node.js v22+](https://nodejs.org/dist/v22.17.0/node-v22.17.0-x64.msi)
2. Clone o repo:
   ```powershell
   git clone https://github.com/OscarNeto021/leilaohub-whatsapp-bridge.git C:\leilaohub-wpp
   cd C:\leilaohub-wpp
   ```
3. Rode o instalador (instala deps + autostart + abre tela de pareamento):
   ```powershell
   .\install.bat
   ```
4. Na tela que abrir:
   - Digite o numero do WhatsApp (ex: `5521999999999`)
   - Clique em Gerar
   - No celular: WhatsApp -> Aparelhos conectados -> Conectar com numero de telefone
   - Digite o codigo de 8 letras

Pronto. O servico fica rodando em background e inicia sozinho com o Windows.

## Endpoints

- `GET /status` — checa se esta conectado
- `GET /pair` — tela de pareamento por codigo
- `GET /qr` — tela de pareamento por QR Code
- `GET /logout` — desconecta o WhatsApp e limpa a sessao
- `POST /send/text` — envia texto: `{ number, text }`
- `POST /send/image` — envia imagem: `{ number, image_url, caption }`
- `POST /send/bulk` — envio em massa com anti-ban

## Anti-ban

O envio em massa (`/send/bulk`) usa:
- Delay 10-25s entre mensagens
- Pausa 2-4min a cada 40 mensagens
- Simulacao de "digitando..." (presence)
- Limite hard de 500 contatos por chamada
- Abort imediato se WhatsApp desconectar

## Troubleshooting

- **Porta 3333 ocupada**: `netstat -ano | findstr :3333` e mata o processo
- **Pareamento falha**: apague a pasta `baileys_auth/` e tente de novo
- **Servico nao sobe no boot**: cheque o atalho em `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\LeilaoHubWhatsApp.vbs`
- **Para debug**: rode `node server.js` em foreground (em vez de via VBS) pra ver logs
