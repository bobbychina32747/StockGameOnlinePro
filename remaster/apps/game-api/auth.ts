import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { UnauthorizedException, ServiceUnavailableException, HttpException } from '@nestjs/common';
import { RoleSessions, REMEMBER_SECONDS } from './role-sessions';
import { MarketId, MARKETS } from '../../packages/domain/types';
export interface Principal {owner:string;name:string;market:MarketId;token?:string;mode:'sandbox'|'site'|'game';rememberMe?:boolean}
export interface AuthConfig {sandbox:boolean;identityBaseUrl:string;siteIdentityBaseUrl?:string;origin:string;allowedOrigins:string[]}
interface RoleSession {
  principal: Principal;
  expires: number;
  gameToken?: string;
  siteToken?: string;
  subject?: string;
  gameSubject?: string;
  family?: string;
}

function loginFamily(role: RoleSession, token: string): string {
  return role.family ?? createHash('sha256').update(token).digest('hex');
}
export class AuthBridge {
  resolveOwner:(subject:string,market:MarketId,gameSubject?:string,persist?:boolean)=>string=(subject,market)=>subject+':'+market;
  private roles = new Map<string, RoleSession>();
  constructor(readonly config:AuthConfig, private readonly remembered?:RoleSessions) {}
  async siteStatus(cookie: string): Promise<{needsAccountSetup:boolean;name?:string}> {
    const sid = cookie.split(';').map(part => part.trim()).find(part => part.startsWith('sid='));
    if (!sid || sid === 'sid=') throw new UnauthorizedException('请先登录站点账号');
    const linked = await this.request('/api/auth/site-session', {create:false}, sid);
    const needsAccountSetup = linked?.needsAccountSetup === true;
    const user = needsAccountSetup ? linked.identity : linked?.user;
    if (!needsAccountSetup && (typeof user?.id !== 'string' || !user.id || typeof linked?.token !== 'string' || !linked.token)) {
      throw new ServiceUnavailableException('游戏账号服务响应无效，请稍后重试');
    }
    const status = {needsAccountSetup};
    return typeof user?.username === 'string' && user.username ? {...status,name:user.username} : status;
  }
  assertOrigin(origin?: string): void {if(origin&&!this.config.allowedOrigins.includes(origin)) throw new UnauthorizedException('请求来源不受信任');}
  createDemo(name: string,market:MarketId='CN'): {token:string;principal:Principal} {
    if(!this.config.sandbox) throw new UnauthorizedException('当前环境未开放沙盒账号');
    if(typeof name!=='string'||name.length<1||name.length>40) throw new UnauthorizedException('演示名称无效');
    if(!MARKETS.includes(market)) throw new UnauthorizedException('请选择有效区服');
    const subject = 'demo:' + randomBytes(12).toString('hex');
    const principal: Principal = {owner:subject+':'+market,name,market,mode:'sandbox'};
    return this.issue({principal, subject, expires:Date.now()+86400000});
  }
  private role(token: string): RoleSession | undefined {
    const cached = this.roles.get(token);
    if (cached) return cached;
    const saved: RoleSession | undefined = this.remembered?.load(token);
    if (saved) this.roles.set(token, saved);
    return saved;
  }
  private issue(role: RoleSession) {
    const token = randomBytes(32).toString('base64url');
    if (role.principal.rememberMe) this.remembered?.save(token, role, role.expires);
    this.roles.set(token, role);
    return {token, principal:role.principal, expires:role.expires};
  }
  async authenticate(token: string, cookie?:string): Promise<Principal> {
    if(!token||token.length>8192) throw new UnauthorizedException('请先登录');
    const session = this.role(token);
    if (!session) throw new UnauthorizedException('请重新选择区服角色登录');
    if (session.expires <= Date.now()) { this.revoke(token); throw new UnauthorizedException('角色会话已过期'); }
    if(session.principal.mode==='game' && session.gameToken) {
      const profile=await this.request('/api/auth/game-profile',undefined,undefined,session.gameToken);
      if(!profile?.user?.id || profile.user.isActive===false || this.resolveOwner(profile.subject,session.principal.market,'game:'+profile.user.id)!==session.principal.owner) {this.revoke(token);throw new UnauthorizedException('账号绑定已变化，请重新登录');}
      session.subject=profile.subject;
      session.gameSubject='game:'+profile.user.id;
      return session.principal;
    }
    if(this.config.sandbox) {
      if(session.principal.mode==='sandbox') return session.principal;
      throw new UnauthorizedException('沙盒会话已失效');
    }
    if(session.principal.mode!=='site' || !session.siteToken) throw new UnauthorizedException('角色会话无效');
    const oldClaims=JSON.parse(Buffer.from(session.siteToken.split('.')[1],'base64url').toString('utf8'));
    if(oldClaims.exp<=Date.now()/1000+60&&cookie){
      const linked=await this.request('/api/auth/site-session',{create:false},cookie);
      const claims=await this.verifySiteToken(linked.token);
      if(claims.sub!==oldClaims.sub||claims.sid!==oldClaims.sid||this.resolveOwner('site:'+claims.sub,session.principal.market,'game:'+linked.user?.id)!==session.principal.owner){this.revoke(token);throw new UnauthorizedException('站点账号已变化，请重新登录');}
      session.siteToken=linked.token;
      session.subject='site:'+claims.sub;
      if(linked.user?.id)session.gameSubject='game:'+linked.user.id;
      if(session.principal.rememberMe)this.remembered?.save(token,session,session.expires);
      return session.principal;
    }
    const claims = await this.verifySiteToken(session.siteToken);
    session.subject = 'site:' + claims.sub;
    return session.principal;
  }
  async switchRealm(token: string, cookie: string, market: MarketId, ensureRole?: (principal:Principal)=>Promise<void>) {
    const current = await this.authenticate(token, cookie);
    const source = this.roles.get(token);
    if (!source?.subject) throw new UnauthorizedException('角色会话已失效');
    if (market === current.market) return {token,principal:current,expires:source.expires};
    // Older remembered site sessions used the original game user as their ledger owner.
    const gameSubject = source.gameSubject ?? (current.owner.startsWith('game:') ? current.owner.slice(0,-(current.market.length+1)) : undefined);
    const owner = current.mode === 'sandbox' ? source.subject+':'+market : this.resolveOwner(source.subject,market,gameSubject);
    const principal = {...current,market,owner};
    const family = loginFamily(source,token);
    if (ensureRole) await ensureRole(principal);
    if (this.roles.get(token)!==source || source.expires<=Date.now()) throw new UnauthorizedException('角色会话已过期');
    const matches = (key:string,role:RoleSession) => role.principal.owner===owner && role.principal.market===market &&
      role.principal.mode===current.mode && role.expires===source.expires && loginFamily(role,key)===family;
    const key = 'rgp-role-'+market+'=';
    const targetToken = cookie.split(';').map(part=>part.trim()).find(part=>part.startsWith(key))?.slice(key.length);
    const target = targetToken && this.role(targetToken);
    if (targetToken && target && matches(targetToken,target)) {
      return {token:targetToken,principal:target.principal,expires:target.expires};
    }
    for (const [otherToken,role] of this.roles) {
      if (matches(otherToken,role)) return {token:otherToken,principal:role.principal,expires:role.expires};
    }
    return this.issue({...source,principal,gameSubject,family});
  }
  async createSiteSession(siteToken:string,market:MarketId,name:string,gameSubject?:string,rememberMe=false):Promise<{token:string;principal:Principal}> {
    const role = await this.prepareSiteRole(siteToken,market,name,gameSubject,rememberMe);
    return role.enter();
  }
  async prepareSiteRole(siteToken:string,market:MarketId,name:string,gameSubject?:string,rememberMe=false) {
    if(!MARKETS.includes(market)) throw new UnauthorizedException('请选择有效区服');
    const claims = await this.verifySiteToken(siteToken);
    const subject = 'site:' + claims.sub;
    return {
      owner:this.resolveOwner(subject,market,gameSubject,false),
      enter:() => {
        const principal:Principal = {owner:this.resolveOwner(subject,market,gameSubject),name,market,mode:'site',rememberMe};
        return this.issue({principal,siteToken,subject,gameSubject,expires:Date.now()+(rememberMe?REMEMBER_SECONDS:86400)*1000});
      },
    };
  }
  async createGameSession(gameToken:string,market:MarketId,rememberMe=false):Promise<{token:string;principal:Principal}> {
    if(!MARKETS.includes(market)||typeof gameToken!=='string'||gameToken.length>8192) throw new UnauthorizedException('游戏会话无效');
    const profile=await this.request('/api/auth/game-profile',undefined,undefined,gameToken);
    if(typeof profile.subject!=='string'||!profile.subject.match(/^(game|site):[A-Za-z0-9_-]{1,128}$/)||typeof profile.user?.username!=='string'||profile.user.isActive===false) throw new UnauthorizedException('游戏账号不可用');
    const principal:Principal={owner:this.resolveOwner(profile.subject,market,'game:'+profile.user.id),name:profile.user.username,market,mode:'game',rememberMe};
    return this.issue({principal,gameToken,expires:Date.now()+(rememberMe?REMEMBER_SECONDS:86400)*1000});
  }
  async verifySiteToken(token: string): Promise<Record<string,any>> {
    try {
      const parts=token.split('.');if(parts.length!==3||parts.some(part=>!/^[A-Za-z0-9_-]+$/.test(part))) throw new Error();
      const header=JSON.parse(Buffer.from(parts[0],'base64url').toString('utf8'));const claims=JSON.parse(Buffer.from(parts[1],'base64url').toString('utf8'));const now=Date.now()/1000;
      if(header.alg!=='EdDSA'||claims.iss!=='https://bobbycn.cc'||claims.aud!=='bobbycn.cc'||typeof claims.sub!=='string'||typeof claims.sid!=='string'||claims.client_id||!Number.isInteger(claims.exp)||!Number.isInteger(claims.iat)||claims.exp<=now||claims.iat>now+60||claims.exp-claims.iat>600) throw new Error();
      const jwks=await this.request('/api/auth/identity/.well-known/jwks.json');const key=jwks.keys?.find((item:any)=>item.kid===header.kid&&item.kty==='OKP'&&item.crv==='Ed25519'&&item.alg==='EdDSA');
      if(!key||!verify(null,Buffer.from(parts[0]+'.'+parts[1]),createPublicKey({key,format:'jwk'}),Buffer.from(parts[2],'base64url'))) throw new Error();
      const active=await this.request('/api/auth/identity/introspect',{token});
      if(active.active!==true||active.sub!==claims.sub||active.sid!==claims.sid) throw new Error();return claims;
    } catch(error) {if(error instanceof HttpException&&(error.getStatus()===429||error.getStatus()>=500)) throw error;throw new UnauthorizedException('站点会话已失效');}
  }
  async request(path: string, body?: unknown, cookie?: string, authorization?:string,clientIp?:string): Promise<any> {
    const headers:Record<string,string>={'Content-Type':'application/json',Origin:this.config.origin};if(cookie) headers.Cookie=cookie;
    if(authorization)headers.Authorization='Bearer '+authorization;
    if(clientIp)headers['X-Forwarded-For']=clientIp;
    try {
      let base=this.config.identityBaseUrl;
      if(path.startsWith('/api/auth/identity/')) {
        const routes=new Map([['/api/auth/identity/token','POST'],['/api/auth/identity/me','GET'],['/api/auth/identity/introspect','POST'],['/api/auth/identity/.well-known/jwks.json','GET'],['/api/auth/identity/logout','POST']]);
        if(routes.get(path)!==(body===undefined?'GET':'POST'))throw new ServiceUnavailableException('不支持的站点身份接口');
        if(!this.config.siteIdentityBaseUrl)throw new ServiceUnavailableException('站点身份服务未配置');
        base=this.config.siteIdentityBaseUrl;
      }
      const target=new URL(base);
      if(!['http:','https:'].includes(target.protocol)||target.username||target.password||target.search||target.hash||target.pathname!=='/')throw new ServiceUnavailableException('账号服务地址配置无效');
      const response=await fetch(new URL(path,target),{method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(5000),redirect:'error'});
      const result=await response.json().catch(()=>({}));
      if([400,401,409,429].includes(response.status)) throw new HttpException({message:typeof result.message==='string'?result.message:Array.isArray(result.message)?result.message[0]:'账号认证失败'},response.status);
      if(!response.ok) throw new ServiceUnavailableException('账号服务暂不可用');return result;
    } catch(error) {if(error instanceof HttpException) throw error;throw new ServiceUnavailableException('无法连接账号服务');}
  }
  revoke(token: string): void {this.remembered?.remove(token);this.roles.delete(token);}

  // Backend credentials stay on the server; the browser receives only an opaque role session.
  backendToken(token:string):string {
    const role = this.roles.get(token);
    const value = role?.gameToken ?? role?.siteToken;
    if(!value)throw new UnauthorizedException('正式角色会话已失效');return value;
  }
  async forward(token:string,path:string,method='GET',body?:unknown):Promise<any> {
    try {
      const response=await fetch(new URL(path,this.config.identityBaseUrl),{method,
        headers:{'Content-Type':'application/json',Origin:this.config.origin,Authorization:'Bearer '+this.backendToken(token)},
        body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000),redirect:'error'});
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new HttpException({message:typeof result.message==='string'?result.message:Array.isArray(result.message)?result.message.join('；'):'交易服务暂不可用'},response.status);
      return result;
    }catch(error){if(error instanceof HttpException)throw error;throw new ServiceUnavailableException('交易服务暂不可用，请核对原操作结果后重试');}
  }
}
export function tokenFrom(request: {headers:Record<string,any>}): string {
  const bearer=String(request.headers.authorization??'');if(bearer.startsWith('Bearer ')) return bearer.slice(7);
  const realm=String(request.headers['x-game-realm']??'CN');const name=['CN','HK','US'].includes(realm)?'rgp-role-'+realm:'rgp-demo';
  const cookies=String(request.headers.cookie??'').split(';').map(item=>item.trim());const cookie=cookies.find(item=>item.startsWith(name+'='))??cookies.find(item=>item.startsWith('rgp-demo='));return cookie?decodeURIComponent(cookie.slice(cookie.indexOf('=')+1)):'';
}
