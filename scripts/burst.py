"""Rajada de emissões simultâneas: unicidade no banco e distribuição entre réplicas.

Uso: python scripts/burst.py [quantidade]   (padrão 60; o barema pede de 50 a 100)
"""
import json
import subprocess
import sys
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed

import urllib3

from testing import ROOT, issue

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)


def distribuicao(desde, correlacoes):
    """Conta, nos logs JSON das APIs, quantas emissões da rajada cada réplica atendeu."""
    r = subprocess.run(['docker', 'compose', 'logs', '--no-color', '--no-log-prefix', '--since', desde, 'api'],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', cwd=ROOT)
    por_replica = Counter()
    for linha in r.stdout.splitlines():
        try:
            entrada = json.loads(linha[linha.index('{'):])
        except ValueError:
            continue
        if entrada.get('message') == 'http_request' and entrada.get('correlation_id') in correlacoes:
            por_replica[entrada.get('instance')] += 1
    return por_replica


def main():
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 60
    desde = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - 2))
    correlacoes = [str(uuid.uuid4()) for _ in range(n)]
    inicio = time.monotonic()
    with ThreadPoolExecutor(max_workers=n) as pool:
        futures = [pool.submit(issue, 1, 'NORMAL', str(uuid.uuid4()), c) for c in correlacoes]
        results = [f.result() for f in as_completed(futures)]
    duracao = time.monotonic() - inicio
    numbers = [r['numero'] for r in results]
    ids = [r['senha_id'] for r in results]
    assert len(set(ids)) == n, (len(set(ids)), n)
    assert len(set(numbers)) == n, (len(set(numbers)), n)
    print(f'PASS: {n} emissões simultâneas em {duracao:.1f} s; {n} IDs e números únicos '
          f'(senhas {min(numbers)} a {max(numbers)}).')
    time.sleep(2)
    por_replica = distribuicao(desde, set(correlacoes))
    for replica, total in sorted(por_replica.items()):
        print(f'  réplica {replica}: {total} requisições')
    if len(por_replica) < 2:
        print('AVISO: só uma réplica apareceu nos logs; confira se a API está com --scale api=2.')


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        print('FAIL:', e, file=sys.stderr)
        sys.exit(1)
