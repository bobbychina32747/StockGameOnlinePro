import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConflictException, HttpException } from '@nestjs/common';
import { Server } from 'socket.io';
import { mkdirSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { WorldRepository } from './repository';
import { GameService } from './service';
import { AuthBridge, tokenFrom } from './auth';
import { GameController } from './controller';
import { snapshot } from './read-model';
export async function createApplication(options:{port?:number;database?:string;sandbox?:boolean;authSandbox?:boolean;tickMs?:number;identityBaseUrl?:string;siteIdentityBaseUrl?:string;allowedOrigins?:string[]}={}) {
  const sandbox=options.sandbox??process.env.REMASTER_SANDBOX!=='false';
  if(sandbox&&process.env.NODE_ENV==='production') throw new Error('Sandbox accounts are disabled in production');
  const root=resolve(__dirname,'../../..');const dataRoot=resolve(root,'data');mkdirSync(dataRoot,{recursive:true});
  const filename=options.database??process.env.REMASTER_DB??resolve(dataRoot,'remaster.sqlite');
  if(filename!==':memory:'&&!resolve(filename).startsWith(dataRoot+sep)) throw new Error('Database must be inside the remaster data directory');
  const repository=new WorldRepository(filename);const game=new GameService(repository,20261010,sandbox?'sandbox':'real');
  const port=options.port??Number(process.env.REMASTER_PORT??8320);const origins=options.allowedOrigins??(process.env.REMASTER_ALLOWED_ORIGINS?.split(',').map(value=>value.trim()).filter(Boolean)??[`http://127.0.0.1:${port}`,`http://localhost:${port}`,'http://127.0.0.1:3320','http://localhost:3320']);
  if(origins.some(origin=>new URL(origin).origin!==origin)) throw new Error('Allowed origins must be exact HTTP(S) origins');
  const authSandbox=options.authSandbox??(process.env.REMASTER_AUTH_MODE==='site'?false:sandbox);
  const auth=new AuthBridge({sandbox:authSandbox,identityBaseUrl:options.identityBaseUrl??process.env.REMASTER_IDENTITY_URL??'http://127.0.0.1:8000',siteIdentityBaseUrl:options.siteIdentityBaseUrl??process.env.REMASTER_SITE_IDENTITY_URL,origin:process.env.REMASTER_SITE_ORIGIN??'https://game.bobbycn.cc',allowedOrigins:origins});
  auth.resolveOwner=(subject,market,gameSubject,persist=true)=>{
    const subjects=[...new Set([subject,...(gameSubject?[gameSubject]:[])])];
    return repository.db.transaction(()=>{
      const rows=subjects.map(key=>repository.db.prepare('SELECT owner FROM role_owners WHERE subject=? AND market=?').get(key,market));
      const candidates=[...rows.filter(Boolean).map(row=>row.owner),...subjects.map(key=>key+':'+market)];
      const funded=[...new Set(candidates.filter(owner=>game.world.accounts[owner+':'+market]))];
      if(funded.length>1)throw new ConflictException('两种身份在该区服已有不同角色，不能自动合并资产');
      // Older setup previews could reserve an owner without creating a player.
      const owner=funded[0]??rows.find(Boolean)?.owner??subject+':'+market;
      if(persist) for(const key of subjects)repository.db.prepare('INSERT INTO role_owners(subject,market,owner) VALUES(?,?,?) ON CONFLICT(subject,market) DO UPDATE SET owner=excluded.owner WHERE owner<>excluded.owner').run(key,market,owner);
      return owner;
    })();
  };
  @Module({controllers:[GameController],providers:[{provide:'GAME',useValue:game},{provide:'AUTH',useValue:auth}]}) class GameApiModule {}
  const app=await NestFactory.create(GameApiModule,{logger:['error','warn']});app.setGlobalPrefix('api');
  app.getHttpAdapter().getInstance().set('trust proxy',process.env.REMASTER_TRUST_PROXY==='1'?1:0);
  app.enableCors({origin:origins,credentials:true,allowedHeaders:['Content-Type','Authorization','Idempotency-Key','X-Game-Realm']});
  app.use((request:any,response:any,next:()=>void)=>{response.setHeader('X-Content-Type-Options','nosniff');response.setHeader('Referrer-Policy','same-origin');response.setHeader('Cache-Control','no-store');next();});
  const express=require('express');app.use('/api',express.json({limit:'64kb'}));
  const staticDirectory=resolve(root,'apps/web/dist');app.use(express.static(staticDirectory));
  const socketServer=new Server(app.getHttpServer(),{path:'/socket.io',cors:{origin:origins,credentials:true},maxHttpBufferSize:100000});const namespace=socketServer.of('/v2');
  namespace.use(async(socket,next)=>{try {auth.assertOrigin(socket.handshake.headers.origin);const token=socket.handshake.auth?.token||tokenFrom({headers:{...socket.handshake.headers,'x-game-realm':socket.handshake.auth?.market??'CN'}});socket.data.principal=await auth.authenticate(token);socket.data.token=token;next();} catch {next(new Error('未登录或会话已失效'));}});
  namespace.on('connection',socket=>{socket.emit('snapshot',snapshot(game.world,socket.data.principal.owner,socket.data.principal.market));});
  let publishing=false;
  game.onCommitted=()=>{if(publishing) return;publishing=true;void (async()=>{try {for(const socket of namespace.sockets.values()) {try {const principal=await auth.authenticate(socket.data.token);socket.emit('snapshot',snapshot(game.world,principal.owner,principal.market));} catch(error) {
    // Do not turn an identity-service timeout/rate limit into a player logout.
    // Skip this snapshot and validate again on the next commit; never emit unverified data.
    if(error instanceof HttpException&&error.getStatus()===401){socket.emit('session-expired');socket.disconnect(true);}
  }}repository.markDelivered(game.world.version);} finally {publishing=false;}})();};
  let closing=false;let timer:ReturnType<typeof setTimeout>|undefined;let tickIndex=0;
  const tickMs=options.tickMs??Number(process.env.REMASTER_TICK_MS??(sandbox?2000:10000));
  if(!Number.isFinite(tickMs)||tickMs<100||tickMs>60000) throw new Error('Invalid tick interval');
  const loop=async()=>{if(closing) return;try {await game.execute({kind:'tick',...(sandbox?{}:{realAt:new Date().toISOString()})},`tick:${game.generation}:${Date.now()}:${++tickIndex}`);} catch(error) {game.healthy=false;game.fence();console.error('Engine write stopped:',error instanceof Error?error.message:'unknown');return;}if(!closing) timer=setTimeout(loop,tickMs);};
  const host=process.env.REMASTER_HOST??'127.0.0.1';if(!['127.0.0.1','0.0.0.0'].includes(host)) throw new Error('Invalid bind host');
  await app.listen(port,host);timer=setTimeout(loop,100);
  return {app,game,auth,repository,socketServer,url:`http://127.0.0.1:${(app.getHttpServer().address() as any).port}`,async close(){closing=true;if(timer) clearTimeout(timer);game.fence();await socketServer.close();await app.close();repository.close();}};
}
if(require.main===module) void createApplication().then(server=>{console.log(`StockGame Remaster: ${server.url} (${server.game.world.mode})`);const shutdown=()=>void server.close().then(()=>process.exit(0));process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown);}).catch(error=>{console.error(error instanceof Error?error.message:'Startup failed');process.exitCode=1;});
