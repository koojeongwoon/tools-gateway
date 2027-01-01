import type { RedisClientType } from "redis";
import type { EnvelopeCrypto } from "../crypto/envelopeCrypto.js";
import type { InputSessions } from "../application/elicitation.js";
import { requireInput, type Continuation } from "../domain/elicitation.js";

// A single atomic admission per question round. The two small indices contain
// digests only. TTLs release abandoned rounds even if no caller ever returns.
const issue = `
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local ttl=math.min(300000,tonumber(ARGV[2])-now)
if ttl <= 0 then return 0 end
for i=2,3 do redis.call('ZREMRANGEBYSCORE',KEYS[i],'-inf',now) end
if redis.call('ZCARD',KEYS[2])>=128 or redis.call('ZCARD',KEYS[3])>=8 then return 0 end
if not redis.call('SET',KEYS[1],ARGV[1],'NX','PX',ttl) then return 0 end
for i=2,3 do
  redis.call('ZADD',KEYS[i],now+ttl,KEYS[1])
  redis.call('PEXPIRE',KEYS[i],301000)
end
return 1`;

const consume = `
local data=redis.call('GETDEL',KEYS[1])
for i=2,3 do redis.call('ZREM',KEYS[i],KEYS[1]) end
return data`;

export class RedisInputSessions implements InputSessions {
  private readonly redis: Pick<RedisClientType, "isReady" | "eval">;
  private inFlight = 0;

  constructor(client: Pick<RedisClientType, "withCommandOptions">, private readonly cipher: EnvelopeCrypto) {
    this.redis = client.withCommandOptions({ timeout: 2000 });
  }

  private async execute(script: string, keys: string[], args: string[]) {
    requireInput(this.redis.isReady && this.inFlight < 32);
    this.inFlight++;
    try {
      return await this.redis.eval(script, { keys, arguments: args });
    } finally {
      this.inFlight--;
    }
  }

  private keys(user: string, digest: string) {
    const prefix = "gateway:{elicitation}:v1:";
    return [prefix + "session:" + digest, prefix + "all", prefix + "owner:" + user];
  }

  async issue(user: string, digest: string, round: Continuation) {
    const raw = JSON.stringify({ digest, round });
    requireInput(Buffer.byteLength(raw) <= 16 * 1024);
    const sealed = JSON.stringify(this.cipher.encrypt(raw));
    const result = await this.execute(issue, this.keys(user, digest), [sealed, String(round.expires)]);
    requireInput(result === 1);
  }

  async consume(user: string, digest: string) {
    const sealed = await this.execute(consume, this.keys(user, digest), []);
    requireInput(typeof sealed === "string" && sealed.length < 34 * 1024);
    const data = JSON.parse(this.cipher.decrypt(JSON.parse(sealed))) as { digest: string; round: Continuation };
    requireInput(data.digest === digest);
    return data.round;
  }
}
