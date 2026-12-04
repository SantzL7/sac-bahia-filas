"""Cria o .env local com senhas aleatórias. Nunca sobrescreve valores existentes.

Se o .env já existe, só acrescenta as chaves que faltam (por exemplo, as credenciais
dos usuários restritos de API e Worker adicionadas depois).
"""
from pathlib import Path
import secrets
import sys

root = Path(__file__).resolve().parents[1]
path = root / '.env'

padrao = {
    'DB_PASSWORD': lambda: secrets.token_urlsafe(24),             # administrador do PostgreSQL (só operação)
    'DB_API_PASSWORD': lambda: secrets.token_urlsafe(24),         # papel sac_api
    'DB_WORKER_PASSWORD': lambda: secrets.token_urlsafe(24),      # papel sac_worker
    'RABBITMQ_PASSWORD': lambda: secrets.token_urlsafe(24),       # administrador do RabbitMQ (só operação)
    'RABBITMQ_API_PASSWORD': lambda: secrets.token_urlsafe(24),   # usuário sac_api
    'RABBITMQ_WORKER_PASSWORD': lambda: secrets.token_urlsafe(24),  # usuário sac_worker
    'JWT_SECRET': lambda: secrets.token_urlsafe(48),
    'STAFF_PASSWORD': lambda: secrets.token_urlsafe(18),
    'STAFF_USERNAME': lambda: 'atendente',
    'AWS_SECRET_ID': lambda: '',
    'AWS_REGION': lambda: 'sa-east-1',
}

existentes = {}
if path.exists():
    for linha in path.read_text(encoding='utf8').splitlines():
        if '=' in linha and not linha.lstrip().startswith('#'):
            chave, valor = linha.split('=', 1)
            existentes[chave] = valor

faltando = {k: gerar() for k, gerar in padrao.items() if k not in existentes}
if path.exists() and not faltando:
    print('.env já existe e está completo; nada foi alterado.')
    sys.exit(0)

texto = path.read_text(encoding='utf8') if path.exists() else ''
if texto and not texto.endswith('\n'):
    texto += '\n'
texto += ''.join(f'{k}={v}\n' for k, v in faltando.items())
path.write_text(texto, encoding='utf8')
try:
    path.chmod(0o600)
except OSError:
    pass

if existentes:
    print(f'.env atualizado: {len(faltando)} chave(s) nova(s) adicionada(s): {", ".join(faltando)}')
else:
    print(f'.env criado: {path}')
if '--quiet' not in sys.argv and 'STAFF_PASSWORD' in faltando:
    print('Credenciais de demonstração — mantenha fora do Git:')
    print(f"  usuário: {faltando.get('STAFF_USERNAME', existentes.get('STAFF_USERNAME'))}")
    print(f"  senha:   {faltando['STAFF_PASSWORD']}")
