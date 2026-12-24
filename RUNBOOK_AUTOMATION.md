# Runbook de ativação

1. Configurar `TOKEN_ENCRYPTION_KEY` e armazenamento persistente.
2. Reconectar OAuth para persistir token server-side.
3. Configurar callback `/api/webhook` e tópico `orders_v2` no Mercado Livre Developers.
4. Subir em `dry-run` e realizar venda controlada.
5. Conferir fila, elegibilidade e policy guard.
6. Somente após validação, definir `ML_AUTOMATION_MODE=production`.
7. Não habilitar resposta por IA nesta versão.

## Liberação de licença pelo e-mail do comprador

Cada anúncio define, no painel, **qual sistema libera** e **por quanto tempo** (vitalícia, 4, 2 ou 1 ano, 6, 3 ou 1 mês). Sem sistema definido, o anúncio só manda a mensagem dele.

1. A mensagem do anúncio sai e o pedido fica em `AWAITING_EMAIL` (tabela `license_requests`).
2. Mensagem nova no Mercado Livre acorda os pedidos pendentes; sem aviso, há conferência a cada 30 minutos.
3. Com um e-mail válido, o agente confere se o pedido continua pago e pede a liberação uma vez por pedido.
4. O aviso no chat só sai depois que o e-mail foi aceito para envio.

Viram `NEEDS_ATTENTION`, com alerta no painel e e-mail para `ALERT_EMAIL_TO`: e-mail duvidoso duas vezes, licença já ativa, pedido cancelado, mais de uma unidade, falha repetida e 7 dias sem resposta. Se o vendedor escrever na conversa, o agente sai (`MANUAL`).

- Obra na Mão: Worker `obra-na-mao-comercial` (binding `OBRA_LICENSING`).
- Demais sistemas: Central de Licenças, `POST /v1/agent/releases`, assinado com o secret `LICENSE_AGENT_SIGNING_JWK`. A chave pública correspondente fica no repositório PDV-ARTISYS.
- Requer a migração `0009_license_release.sql` antes de publicar.

## Pausar anúncio pelo agente

- Inclua o anúncio em `listing_commands` (`command='pause'`, sem `finished_at`). O agendamento pausa no Mercado Livre e grava o resultado em `result`: `PAUSED` ou `ALREADY_PAUSED` indicam sucesso.
- O agente não reativa, encerra nem exclui anúncio. Reative no próprio Mercado Livre.
- Requer a migração `0010_listing_commands.sql` antes de publicar.
