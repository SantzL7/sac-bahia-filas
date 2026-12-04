const amqp = require('amqplib');
const {log}=require('../../shared/log');
const {backoffMs}=require('../../shared/core');
function startSubscriber(onEvent){
  let stopped=false;
  let conn=null;
  let attempts=0;
  let pending=null;
  // Agenda uma única reconexão por vez, com recuo exponencial e jitter (até 8 s).
  function schedule(reason){
    if(stopped||pending)return;
    const delay=backoffMs(attempts,500,8000);attempts++;
    log('warn','rabbit_reconnect_scheduled',{reason,attempt:attempts,retry_in_ms:delay});
    pending=setTimeout(()=>{pending=null;loop();},delay);
  }
  async function loop(){
    if(stopped)return;
    try {
      conn=await amqp.connect(process.env.AMQP_URL, {timeout:3000});
      conn.on('error', e=>log('warn','rabbit_connection_error',{error:e.message}));
      conn.on('close',()=>{if(!stopped){log('warn','rabbit_disconnected');schedule('connection_closed');}});
      const ch=await conn.createChannel();
      await ch.assertExchange('sac.notifications','fanout',{durable:true});
      const q=await ch.assertQueue('',{exclusive:true,autoDelete:true});
      await ch.bindQueue(q.queue,'sac.notifications','');
      await ch.consume(q.queue,(msg)=>{
        if(!msg)return;
        try {const event=JSON.parse(msg.content.toString('utf8'));onEvent(event);ch.ack(msg);}
        catch(e){log('error','notification_invalid',{error:e.message});ch.ack(msg);}
      });
      attempts=0;
      log('info','rabbit_subscribed',{queue:q.queue});
    }catch(e){
      log('warn','rabbit_subscribe_retry',{error:e.message});
      try{await conn?.close()}catch{/* conexão já encerrada */}
      schedule('subscribe_failed');
    }
  }
  loop();
  return ()=>{stopped=true;if(pending)clearTimeout(pending);conn?.close().catch(()=>{});};
}
module.exports={startSubscriber};
