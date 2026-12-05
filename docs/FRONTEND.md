# Interface web e inicialização local

A interface oferece três visões do mesmo sistema distribuído: **Cidadão**, **Atendimento** e **Apresentação**. Emissão, consulta, chamada e finalização usam a API real. As notificações vêm do RabbitMQ pelo WebSocket das APIs. O domínio continua sendo uma simulação acadêmica, sem vínculo com o SAC Bahia oficial.

## Abrir no Windows

Instale o Docker Desktop com Compose v2 e contêineres Linux. Baixe ou clone o repositório e, dentro da pasta, dê dois cliques em `iniciar.bat`. Pelo PowerShell:

```powershell
.\iniciar.bat
```

Não é necessário instalar Python, Node.js ou npm para usar o frontend, nem executar o atalho como administrador. A configuração inicial do próprio Docker pode exigir etapas adicionais do Windows. Na primeira execução, a construção baixa imagens e dependências pela internet.

O atalho chama `scripts/iniciar.ps1`, que:

1. Procura o Docker no PATH e nas instalações padrão do usuário ou da máquina.
2. Inicia o Docker Desktop se o motor ainda não estiver disponível e aguarda por até três minutos.
3. Gera apenas as chaves ausentes do `.env`, usando aleatoriedade criptográfica e valores base64url.
4. Preserva as credenciais existentes e os volumes de dados.
5. Constrói e inicia duas APIs, dois Workers, PostgreSQL, RabbitMQ, Traefik e o painel Dozzle.
6. Abre [https://localhost:8443](https://localhost:8443) depois da inicialização.

O comando do Compose executado é:

```powershell
docker compose --profile observabilidade up -d --build --scale api=2 --wait --wait-timeout 180
```

O núcleo tem sete contêineres persistentes. O Dozzle é um oitavo contêiner opcional, habilitado pelo atalho. `db-init` e `rabbit-init` encerrados com código zero são esperados: são tarefas de configuração, não serviços permanentes. O navegador e o cliente Python são clientes externos à contagem dos contêineres.

### Primeiro acesso e certificado

O Traefik fornece um certificado **autoassinado de desenvolvimento**. O navegador pode mostrar um aviso na primeira visita. Confirme manualmente a exceção apenas para o endereço local esperado, `https://localhost:8443`.

O script não instala certificados, não altera a confiança do Windows e não desvia automaticamente desse aviso. Não existe uma versão HTTP da aplicação como alternativa. Se a política do navegador impedir uma exceção local, será necessário configurar um certificado confiável para esse ambiente antes de usá-lo nesse navegador.

### Usuário e senha de Atendimento

No seu console local interativo, execute:

```powershell
.\iniciar.bat -MostrarCredenciais
```

O parâmetro mostra somente o usuário e a senha de atendimento da configuração local. O script omite essa saída quando o console está redirecionado. Sem o parâmetro, nenhuma senha é impressa. Não grave essa parte da tela nem copie o `.env` para o GitHub.

O `.env` é gerado sem depender de Python. Não copie o arquivo `.env.example` com os valores `CHANGE_ME` para iniciar: eles são marcadores de documentação. Se houver uma chave existente vazia ou com esse marcador, o inicializador informa o nome da chave e pede sua correção, sem substituir silenciosamente a credencial de um banco já criado.

Para iniciar sem abrir uma aba:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\iniciar.ps1 -SemAbrirNavegador
```

Essa política de execução se aplica somente ao processo iniciado. O script não modifica a política persistente do Windows. É possível ampliar a espera pelo Docker, se necessário, com `-TempoDockerSegundos 300`, até o limite de 600 segundos.

## Cidadão

1. Escolha um posto e confira a fila e a estimativa de espera.
2. Selecione atendimento convencional ou prioritário.
3. Clique em **Retirar minha senha**.
4. Mantenha a página aberta para acompanhar a posição, a chamada e a finalização.

A senha e o token de consulta ficam no `sessionStorage` da aba. Atualizar essa aba permite recuperar o acompanhamento. Ao encerrar a sessão da aba, esse armazenamento deixa de ser uma forma persistente de guardar a senha. A interface também continua em memória se o navegador bloquear o armazenamento.

### Se a resposta da emissão se perder

Antes de enviar a emissão, a interface guarda a `Idempotency-Key` pendente na sessão da aba, junto do posto e da categoria. Se o servidor criar a senha e a resposta não chegar ao navegador, uma nova tentativa para o mesmo posto e categoria reutiliza essa chave. A API devolve a mesma senha, em vez de criar outra. A chave pendente também é recuperada ao recarregar a aba, enquanto o `sessionStorage` estiver disponível.

A proteção depende de manter a mesma solicitação. Escolher outro posto ou categoria representa um pedido diferente. Limpar o armazenamento ou encerrar a sessão da aba remove a possibilidade de recuperar uma chave pendente que só existia ali. Depois que a emissão é confirmada, a interface guarda a senha recebida e encerra a pendência.

O botão **Ativar som** depende de uma interação do usuário, conforme as restrições de áudio do navegador. O acompanhamento visual funciona sem som.

Os números mostrados depois da emissão vêm da API. A ilustração de bilhete na tela vazia é apenas um convite para retirar uma senha. Estimativas de espera usam os dados simulados do protótipo.

## Atendimento

1. Escolha o posto, informe o usuário e a senha locais e entre.
2. Selecione um dos guichês cadastrados para esse posto.
3. Clique em **Chamar próxima senha**.
4. Conclua a senha em andamento com **Finalizar atendimento**.

Os guichês são consultados na API depois do login. A interface não presume que o ID do guichê seja igual ao ID do posto. No mesmo posto podem existir vários guichês.

O painel mostra as senhas chamadas e ainda não finalizadas. Atualizar a página recupera esses atendimentos pela API. A interface desabilita a próxima chamada no guichê que ainda possui uma senha em atendimento. As verificações de autenticação, escopo de posto e estado do atendimento continuam no servidor.

Se a resposta de **Chamar próxima senha** ou **Finalizar atendimento** se perder, a interface consulta novamente os atendimentos e a fila. Ela não repete automaticamente o POST. Se também não conseguir confirmar o estado, mantém as ações bloqueadas e pede **Atualizar** antes de uma nova chamada. As ações só voltam a ser habilitadas depois que uma leitura válida confirma o estado atual. Isso evita que uma resposta perdida leve a pessoa a chamar outra senha sem conferir a operação anterior.

Use **Sair da conta** para remover a sessão de atendimento da aba. As ações já gravadas no banco são preservadas.

## Apresentação

A visão possui duas abas e usa o posto selecionado na parte superior.

### Painel de chamadas

Exibe a senha chamada, o guichê e as chamadas recentes do posto. É apropriado para uma janela separada durante a gravação ou para a opção **Tela cheia**.

O endpoint público fornece apenas os campos de exibição da chamada e um token de papel `PAINEL`, restrito à leitura dos eventos daquele posto. Esse token não permite chamar ou finalizar senhas, consultar uma senha privada ou listar atendimentos protegidos.

### Bancada técnica

As ferramentas fazem requisições reais ao sistema:

| Ferramenta | O que executa | Como interpretar |
|---|---|---|
| **Verificar réplicas** | Doze consultas a `/health/ready` pelo gateway | Conta os valores de `X-Node-ID` que efetivamente responderam nessa amostra |
| **Executar rajada** | Cinquenta ou cem emissões simultâneas no posto selecionado | Compara IDs e números das respostas recebidas e informa falhas e duração no navegador |
| **Gerar erro 404 rastreável** | Consulta um posto inexistente com `X-Correlation-ID` | Mostra o erro, o ID devolvido e a API que respondeu, para busca nos logs |
| **Baixar registro** | Exporta os metadados acumulados nesta sessão em JSON | Permite preservar a medição e os identificadores sem exportar credenciais |

**A rajada cria senhas simuladas e as mantém na fila.** Ela não apaga dados quando termina. Faça o fluxo curto de atendimento antes da rajada ou use senhas prioritárias para a demonstração posterior, respeitando as regras da fila.

A duração inclui o caminho observado pelo navegador e varia com a máquina e a rede. A amostra de nós pode ter uma distribuição desigual. A verificação de unicidade compara as emissões recebidas nessa rajada; ela não substitui uma auditoria de todas as tabelas do banco.

O registro de sessão combina metadados de requisições HTTP e eventos WebSocket. `X-Node-ID` identifica a API que respondeu. Um `correlation_id` liga os registros de uma mesma operação; isso não equivale a tracing distribuído com spans.

O botão **Abrir Dozzle** acessa [http://localhost:8081](http://localhost:8081). Cole o ID de uma operação na busca. Uma requisição rejeitada com 404 termina na API, sem gerar um evento no Worker. Para observar a passagem pela outbox, Worker e notificações, use uma emissão válida.

Os testes de interrupção de contêineres, Circuit Breaker e DLQ continuam nos scripts de bancada. A página não recebe acesso ao socket Docker para executá-los:

```powershell
.\.venv\Scripts\python.exe scripts/chaos.py
.\.venv\Scripts\python.exe scripts/broker_chaos.py
.\.venv\Scripts\python.exe scripts/circuit_breaker_test.py
.\.venv\Scripts\python.exe scripts/dlq.py
```

Esses comandos exigem o cliente/dependências Python instalados e o ambiente Docker disponível. Consulte [os testes documentados](TESTES.md) e [o roteiro de apresentação](APRESENTACAO.md).

## Comunicação e autenticação

O frontend é HTML, CSS e JavaScript local, sem CDN ou etapa de build própria. As APIs Express servem `frontend/`. O Traefik entrega a interface, a API REST e o WebSocket pela mesma origem HTTPS. O Dockerfile copia os assets e o contrato `openapi.yaml` para a imagem.

O browser usa WSS e envia a autenticação no handshake por subprotocolos: `sac.v1` e `bearer.<JWT>`. O servidor negocia apenas `sac.v1`, sem refletir o token na resposta. O cliente Python mantém o cabeçalho `Authorization: Bearer`. Tokens na query string não são aceitos. Quando o browser envia `Origin`, o host deve corresponder ao da requisição.

Os clientes consultam a API ao iniciar, ao receber uma notificação, ao reconectar ou quando a pessoa clica em **Atualizar**. Não existe polling HTTP periódico da fila. As novas consultas recuperam o estado oficial no PostgreSQL. O WebSocket não oferece replay histórico de todos os eventos perdidos.

Se um evento chegar enquanto uma consulta anterior ainda está em andamento, o agendador marca outra leitura para reconciliar a alteração depois da leitura atual. Essa coordenação vale para Cidadão, Atendimento e Painel de chamadas. Ao retornar a uma aba visível, a interface também consulta o estado novamente. Reconectar e reconciliar recuperam o estado atual; não transformam o WebSocket em um histórico durável de eventos.

O backend inclui as rotas de apoio abaixo, também descritas no [contrato OpenAPI](../openapi.yaml):

| Rota | Acesso |
|---|---|
| `GET /api/v1/postos/{id}/guiches` | Atendente autorizado no posto |
| `GET /api/v1/postos/{id}/atendimentos` | Atendente autorizado no posto |
| `GET /api/v1/postos/{id}/painel` | Dados públicos das chamadas e token limitado ao painel |
| `GET /openapi.yaml` | Contrato público, para leitura ou importação |

O contrato não é uma tela Swagger interativa. JWTs não são colocados nas URLs nem no registro de evidências. Senhas não ficam salvas no frontend. Os tokens de sessão continuam sendo credenciais de acesso e não devem ser compartilhados em capturas.

## QA do frontend no navegador

Os testes de navegador são opcionais para quem desenvolve ou valida o projeto. Usar a interface pelo atalho Windows continua exigindo apenas o Docker. Para executar o QA, tenha Node.js 22+, o módulo Playwright e um navegador compatível, com o sistema já iniciado.

Se o Playwright não estiver disponível no ambiente de desenvolvimento, instale a biblioteca sem alterar `package.json` nem o lockfile, e prepare o Chromium:

```powershell
npm install --no-save --package-lock=false playwright
npx playwright install chromium
```

Os detalhes de instalação e seleção de navegador estão na [documentação da biblioteca Playwright](https://playwright.dev/docs/library) e no [guia de navegadores](https://playwright.dev/docs/browsers). Essa preparação é exclusiva do QA; não é uma dependência da aplicação em produção.

### Fluxo, capturas e bancada

Sem `--run`, o script imprime o plano sem enviar requisições:

```powershell
node scripts/frontend_e2e.cjs
```

Os modos de execução são:

```powershell
# Fluxo completo da interface, sem a rajada opcional.
node scripts/frontend_e2e.cjs --run

# Somente a bancada de erro 404 e exportação do registro.
node scripts/frontend_e2e.cjs --run --lab-only

# Fluxo completo e, ao final, uma rajada real de 50 senhas simuladas.
node scripts/frontend_e2e.cjs --run --burst
```

O fluxo completo verifica login inválido e válido, emissão prioritária, reuso da chave de idempotência, WSS, chamada e finalização, recuperação ao recarregar, permissões, três visões no viewport móvel, réplicas, Correlation ID e exportação. Os testes usam o posto simulado 2 e o guichê real de ID 2. A opção `--burst` cria mais cinquenta senhas na fila. Os scripts não removem essas senhas nem apagam o banco.

Relatórios e capturas ficam, por padrão, em `../frontend_qa/`, fora da pasta do repositório. O modo completo usa `report.json`; `--lab-only` usa `report-lab.json`. O relatório descreve o que foi executado e o resultado de cada cenário. As verificações evitam gravar senhas e JWTs visíveis nas capturas.

As variáveis opcionais permitem usar outro runtime de QA:

| Variável | Uso |
|---|---|
| `SAC_URL` | Origem HTTPS local, por padrão `https://localhost:8443` |
| `SAC_QA_OUTPUT` | Pasta de saída dos relatórios e capturas |
| `SAC_PLAYWRIGHT_MODULE` | Caminho para um módulo Playwright já instalado em outro runtime |
| `SAC_BROWSER_CHANNEL` | Canal do navegador, por exemplo `msedge`; o padrão é Chromium |

O QA limita as credenciais locais a uma origem de loopback e usa um contexto de navegador próprio para o certificado de desenvolvimento. Isso não instala uma CA nem muda a confiança do navegador usado pela pessoa.

### Recuperação de respostas perdidas

O teste dedicado imprime o plano sem fazer requisições quando executado sem argumentos:

```powershell
node scripts/frontend_recovery_e2e.cjs
```

Para executar os cenários contra o sistema real:

```powershell
node scripts/frontend_recovery_e2e.cjs --run
```

Esse teste usa o posto 2 e o guichê de ID 2, que deve estar livre antes do início. Se encontrar um atendimento pré-existente nesse guichê, o teste informa a condição e falha, sem finalizá-lo. Ele interrompe respostas somente no contexto do navegador de QA, depois de as operações chegarem ao backend real, e verifica:

1. **Emissão confirmada no servidor, resposta perdida no navegador:** recarregar restaura o posto e a categoria pendentes. A tentativa seguinte reutiliza a mesma chave e recupera o mesmo ID de senha, com resposta de reuso, sem nova emissão.
2. **Evento durante uma consulta em andamento:** o teste retém uma resposta real com estado `AGUARDANDO`, chama a senha e deixa o evento WSS chegar antes de liberar a leitura anterior. O cliente reconcilia o estado seguinte e mostra `CHAMADA`.
3. **Resposta da chamada perdida:** o painel do atendente recupera o atendimento pela consulta e mantém a próxima chamada bloqueada enquanto o guichê está ocupado.

Ao terminar o fluxo, o teste finaliza apenas a senha que criou para esse QA. Ele não limpa a fila, não injeta dados fictícios no lugar da API e não reinicia os contêineres. A retenção e o descarte de respostas servem para reproduzir falhas de comunicação no browser.

O relatório fica em `../frontend_qa/recovery/report-recovery.json`, junto das capturas dos cenários. `SAC_QA_OUTPUT` permite trocar a pasta de saída. A existência do script não significa que o teste passou: confira o resultado do relatório da execução escolhida antes de usá-lo como evidência.

## Solução de problemas

| Situação | Verificação |
|---|---|
| Docker não encontrado | Instale o Docker Desktop com Compose v2. O script procura no PATH, em `%LOCALAPPDATA%\Programs\DockerDesktop` e em `%ProgramFiles%\Docker\Docker` |
| Docker demora a iniciar | Abra o Desktop, confirme o motor de contêineres Linux e execute o atalho novamente |
| Navegador mostra erro de certificado | Confirme manualmente a exceção de desenvolvimento para `localhost:8443`, se o navegador permitir |
| Interface informa conexão indisponível | Confira `docker compose ps` e tente novamente depois de os serviços estarem prontos |
| Login recusado | Consulte as credenciais locais em um console interativo com `iniciar.bat -MostrarCredenciais` e confira o posto selecionado |
| Nenhum guichê disponível | Confirme os guichês ativos daquele posto. Não substitua IDs por suposição |
| Só uma API aparece na bancada | Confira se existem duas APIs saudáveis; uma amostra pequena não garante divisão igual |
| RabbitMQ fora do ar | A outbox pode reter eventos enquanto as notificações ficam atrasadas. Aguarde o broker e a reconexão |
| Dozzle não abre | O atalho o habilita. Para iniciar manualmente: `docker compose --profile observabilidade up -d logs` |

Para desligar, use `docker compose down`. Os dados ficam nos volumes. O inicializador não usa `down -v`, não troca credenciais existentes e não oferece botão de reset das filas.

## Limites mantidos

O frontend facilita o uso e a demonstração, mas não altera as garantias da arquitetura: escala manual, PostgreSQL e Traefik únicos, rede interna sem mTLS e observabilidade baseada em logs correlacionados. O certificado autoassinado e o acesso administrativo publicado no loopback são escolhas do ambiente local. O modo AWS continua opcional e segue as instruções do [README](../README.md#8-aws-secrets-manager).
