"""Cliente REST + WebSocket para o protótipo acadêmico SAC Bahia.
A opção --inseguro é exclusiva para o certificado de desenvolvimento do Traefik.
"""
import argparse
import json
import os
import random
import ssl
import sys
import time
import uuid
from urllib.parse import urlsplit, urlunsplit
import requests


def parser_builder():
    p=argparse.ArgumentParser(description='Cliente do SAC Bahia (simulação acadêmica)')
    p.add_argument('--url',default=os.getenv('SAC_URL','https://localhost:8443'),help='URL base do gateway')
    p.add_argument('--inseguro',action='store_true',help='Apenas demo local: ignora validação TLS')
    sub=p.add_subparsers(dest='comando',required=True)
    sub.add_parser('postos',help='Listar postos')
    f=sub.add_parser('fila');f.add_argument('--posto',type=int,required=True)
    e=sub.add_parser('emitir');e.add_argument('--posto',type=int,required=True);e.add_argument('--categoria',choices=['NORMAL','PRIORITARIA'],default='NORMAL');e.add_argument('--chave',help='Idempotency-Key opcional')
    lg=sub.add_parser('login');lg.add_argument('--posto',type=int,required=True);lg.add_argument('--usuario',default='atendente');lg.add_argument('--senha',help='Se omitida, pede senha sem ecoar')
    c=sub.add_parser('consultar');c.add_argument('--senha-id',required=True);c.add_argument('--token',default=os.getenv('SAC_TOKEN'))
    ch=sub.add_parser('chamar');ch.add_argument('--guiche',type=int,required=True);ch.add_argument('--token',default=os.getenv('SAC_TOKEN'))
    fin=sub.add_parser('finalizar');fin.add_argument('--senha-id',required=True);fin.add_argument('--token',default=os.getenv('SAC_TOKEN'))
    a=sub.add_parser('acompanhar');a.add_argument('--posto',type=int,required=True);a.add_argument('--token',default=os.getenv('SAC_TOKEN'));a.add_argument('--senha-id',help='Se informado, mostra o painel da senha (posição e espera) atualizado a cada evento');a.add_argument('--bruto',action='store_true',help='Mostra eventos e estado em JSON em vez do painel')
    return p


def call(base,method,path,token=None,payload=None,headers=None,verify=True):
    url=base.rstrip('/')+path
    h=dict(headers or {})
    if token:h['Authorization']=f'Bearer {token}'
    try:
        r=requests.request(method,url,json=payload,headers=h,timeout=6,verify=verify)
    except requests.RequestException as e:
        raise RuntimeError(f'Falha de rede: {e}') from e
    try:data=r.json()
    except ValueError:data={'erro':r.text[:300]}
    if not r.ok:raise RuntimeError(f'HTTP {r.status_code}: {json.dumps(data,ensure_ascii=False)}')
    return data


def backoff(tentativa,base=1.0,limite=15.0):
    """Recuo exponencial com jitter: 1s, 2s, 4s... até o limite, com variação aleatória."""
    atraso=min(limite,base*(2**tentativa))
    return random.uniform(atraso/2,atraso)


NOMES_EVENTO={'SENHA_EMITIDA':'nova senha emitida','SENHA_CHAMADA':'senha chamada no guichê',
              'SENHA_FINALIZADA':'atendimento finalizado'}


def codigo_senha(info):
    prefixo='P' if info.get('categoria')=='PRIORITARIA' else 'N'
    return f"{prefixo}{int(info.get('numero') or 0):03d}"


def desenhar_painel(posto,info,ultimo_evento=None,aviso=None):
    """Tela do cidadão: redesenhada a cada evento recebido pelo WebSocket."""
    status=info.get('status')
    linhas=[f"Sua senha:   {codigo_senha(info)} ({info.get('categoria','').lower()})"]
    if status=='AGUARDANDO':
        espera=info.get('tempo_espera_minutos')
        linhas+=[f"Posição:     {info.get('posicao')}º na fila",
                 f"Espera:      ~{espera} min" if espera is not None else 'Espera:      calculando (nenhum guichê ativo)',
                 'Status:      AGUARDANDO']
    elif status=='CHAMADA':
        linhas+=['', f">>> SUA VEZ! Dirija-se ao guichê {info.get('guiche_id')} <<<", '']
    else:
        linhas+=['', 'Atendimento finalizado. Obrigado!', '']
    linhas.append(f"Atualizado:  {time.strftime('%H:%M:%S')} · via WebSocket")
    if ultimo_evento:
        linhas.append(f"Último evento: {NOMES_EVENTO.get(ultimo_evento.get('evento'),ultimo_evento.get('evento'))}")
    titulo=f' SAC Bahia · Posto {posto} '
    largura=max(len(titulo)+4,*(len(linha) for linha in linhas))+2
    saida=['\033[2J\033[H┌'+titulo.center(largura,'─')+'┐']
    saida+=[f'│ {linha.ljust(largura-2)} │' for linha in linhas]
    saida.append('└'+'─'*largura+'┘')
    if ultimo_evento:
        saida.append(f"correlation_id: {ultimo_evento.get('correlation_id')}")
    if aviso:saida.append(aviso)
    saida.append('Ctrl+C encerra.')
    if status=='CHAMADA':saida[-1]+='\a'
    print('\n'.join(saida),flush=True)


def habilitar_ansi_windows():
    """Ativa sequências ANSI (limpar tela) no console do Windows, sem chamar o shell."""
    if os.name!='nt':return
    try:
        import ctypes
        kernel32=ctypes.windll.kernel32
        handle=kernel32.GetStdHandle(-11)
        modo=ctypes.c_uint32()
        if kernel32.GetConsoleMode(handle,ctypes.byref(modo)):
            kernel32.SetConsoleMode(handle,modo.value|0x0004)
    except (AttributeError,OSError):
        pass


def follow(args,verify):
    from websocket import create_connection, WebSocketTimeoutException
    if not args.token:raise RuntimeError('Informe --token ou variável SAC_TOKEN')
    parsed=urlsplit(args.url)
    protocol='wss' if parsed.scheme=='https' else 'ws'
    url=urlunsplit((protocol,parsed.netloc,'/ws','',''))
    painel=bool(args.senha_id) and not args.bruto
    if painel:habilitar_ansi_windows()
    print('Conectando ao canal de eventos; Ctrl+C encerra. Reconecta após falhas.')
    falhas=0
    aviso=None
    while True:
        try:
            kwargs={'header':[f'Authorization: Bearer {args.token}'],'timeout':8}
            if protocol=='wss' and not verify:
                kwargs['sslopt']={'cert_reqs':ssl.CERT_NONE,'check_hostname':False}
            ws=create_connection(url,**kwargs)
            falhas=0
            try:
                # O timeout acima vale para o handshake; depois disso a espera
                # por eventos pode ficar ociosa sem ser tratada como falha.
                ws.settimeout(60)
                # Não há polling HTTP; a consulta ocorre apenas após evento ou reconexão.
                if args.senha_id:
                    info=call(args.url,'GET',f'/api/v1/senhas/{args.senha_id}',args.token,verify=verify)
                    if painel:desenhar_painel(args.posto,info,aviso=aviso)
                    else:print(json.dumps(info,ensure_ascii=False))
                    aviso=None
                while True:
                    try:
                        message=ws.recv()
                    except WebSocketTimeoutException:
                        continue
                    if not message:raise RuntimeError('Canal encerrado')
                    event=json.loads(message)
                    if event.get('posto_id')!=args.posto:continue
                    if not painel:print('Evento:',json.dumps(event,ensure_ascii=False))
                    if args.senha_id and event.get('tipo')=='FILA_ATUALIZADA':
                        info=call(args.url,'GET',f'/api/v1/senhas/{args.senha_id}',args.token,verify=verify)
                        if painel:desenhar_painel(args.posto,info,event)
                        else:print('Estado:',json.dumps(info,ensure_ascii=False))
            finally:ws.close()
        except KeyboardInterrupt:return
        except Exception as e:
            atraso=backoff(falhas);falhas+=1
            aviso=f'Conexão perdida ({e}); reconectado após {falhas} tentativa(s).'
            print(f'Conexão indisponível: {e}; reconectando em {atraso:.1f} s (tentativa {falhas})...',file=sys.stderr)
            time.sleep(atraso)


def main():
    args=parser_builder().parse_args()
    # Evita falha de codificação em consoles/redirecionamentos sem UTF-8.
    for stream in (sys.stdout,sys.stderr):
        try:stream.reconfigure(errors='replace')
        except (AttributeError,ValueError):pass
    if args.inseguro:
        import urllib3
        urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
    if not args.inseguro and args.url.startswith('https://localhost'):
        print('Para o certificado local gerado automaticamente pelo Traefik, use --inseguro. Não use em produção.',file=sys.stderr)
    try:
        verify=not args.inseguro
        if args.comando=='acompanhar':return follow(args,verify)
        if args.comando=='postos':out=call(args.url,'GET','/api/v1/postos',verify=verify)
        elif args.comando=='fila':out=call(args.url,'GET',f'/api/v1/postos/{args.posto}/fila',verify=verify)
        elif args.comando=='emitir':
            key=args.chave or str(uuid.uuid4())
            out=call(args.url,'POST',f'/api/v1/postos/{args.posto}/senhas',
                payload={'categoria':args.categoria},headers={'Idempotency-Key':key},verify=verify)
            print('Idempotency-Key:',key)
        elif args.comando=='login':
            import getpass
            password=args.senha or getpass.getpass('Senha de atendente: ')
            out=call(args.url,'POST','/api/v1/auth/atendente',payload={'usuario':args.usuario,'senha':password,'posto_id':args.posto},verify=verify)
        else:
            if not args.token:raise RuntimeError('Informe --token ou variável SAC_TOKEN')
            if args.comando=='consultar':out=call(args.url,'GET',f'/api/v1/senhas/{args.senha_id}',token=args.token,verify=verify)
            elif args.comando=='chamar':out=call(args.url,'POST',f'/api/v1/guiches/{args.guiche}/chamar',token=args.token,verify=verify)
            elif args.comando=='finalizar':out=call(args.url,'POST',f'/api/v1/senhas/{args.senha_id}/finalizar',token=args.token,verify=verify)
        print(json.dumps(out,ensure_ascii=False,indent=2))
    except (RuntimeError,requests.RequestException) as e:
        print(f'Erro: {e}',file=sys.stderr);sys.exit(1)

if __name__=='__main__':main()
