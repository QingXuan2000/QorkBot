import type { GatewayStore } from '../store/sqlite-store.js';
import type { ModelUsage } from './protocol/index.js';
import type { DatabaseSync } from 'node:sqlite';

export interface ModelPricing {
  channelModelId: string; revision: number; currency: string;
  inputMicrosPerMillion: number; outputMicrosPerMillion: number; cachedInputMicrosPerMillion: number | null;
  effectiveAt: number; createdAt: number;
}
export interface ModelPricingInput {
  channelModelId: string; currency: string; inputMicrosPerMillion: number; outputMicrosPerMillion: number;
  cachedInputMicrosPerMillion?: number | null; effectiveAt?: number;
}

export class ModelPricingCatalog {
  constructor(private readonly store: GatewayStore, private readonly now: () => number = Date.now,
    private readonly audit?: (db: import('node:sqlite').DatabaseSync, action: string, payload: Record<string, unknown>) => void) {}

  createRevisionInTransaction(db: DatabaseSync, input: ModelPricingInput): ModelPricing {
    const currency=input.currency.trim().toUpperCase();
    for (const [name,value] of Object.entries({input:input.inputMicrosPerMillion,output:input.outputMicrosPerMillion})) {
      if (!Number.isSafeInteger(value)||value<0) throw new RangeError(`${name} price must be a non-negative safe integer.`);
    }
    if (input.cachedInputMicrosPerMillion!==undefined&&input.cachedInputMicrosPerMillion!==null
      &&(!Number.isSafeInteger(input.cachedInputMicrosPerMillion)||input.cachedInputMicrosPerMillion<0)) throw new RangeError('Cached input price must be a non-negative safe integer.');
    if (!/^[A-Z]{3}$/.test(currency)) throw new TypeError('Pricing currency must be an ISO-style three-letter code.');
    const now=this.now(),effectiveAt=input.effectiveAt??now;
    if (!Number.isSafeInteger(effectiveAt)||effectiveAt<0) throw new RangeError('Pricing effectiveAt must be a non-negative timestamp.');
    const channelModel=db.prepare('SELECT 1 FROM channel_models cm JOIN channels c ON cm.channel_id=c.id JOIN logical_models lm ON cm.logical_model_id=lm.id WHERE cm.id=? AND cm.deleted_at IS NULL AND c.deleted_at IS NULL AND lm.deleted_at IS NULL').get(input.channelModelId);
    if(!channelModel)throw new Error('Channel Model does not exist.');
    const revision=Number(db.prepare('SELECT COALESCE(MAX(revision),0)+1 AS n FROM model_pricings WHERE channel_model_id=?').get(input.channelModelId)?.n);
    db.prepare(`INSERT INTO model_pricings(channel_model_id,revision,currency,input_micros_per_million,output_micros_per_million,cached_input_micros_per_million,effective_at,created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(input.channelModelId,revision,currency,input.inputMicrosPerMillion,input.outputMicrosPerMillion,input.cachedInputMicrosPerMillion??null,effectiveAt,now);
    this.audit?.(db,'model.pricing.create',{channelModelId:input.channelModelId,revision,currency,effectiveAt});
    return {channelModelId:input.channelModelId,revision,currency,inputMicrosPerMillion:input.inputMicrosPerMillion,outputMicrosPerMillion:input.outputMicrosPerMillion,
      cachedInputMicrosPerMillion:input.cachedInputMicrosPerMillion??null,effectiveAt,createdAt:now};
  }

  list(channelModelId?: string): ModelPricing[] {
    return this.store.read((db)=>{
      const rows=(channelModelId
        ?db.prepare('SELECT * FROM model_pricings WHERE channel_model_id=? ORDER BY revision DESC').all(channelModelId)
        :db.prepare('SELECT * FROM model_pricings ORDER BY channel_model_id,revision DESC').all()) as Array<Record<string,unknown>>;
      return rows.map((row)=>this.#fromRow(row));
    });
  }

  at(channelModelId: string, at = this.now()): ModelPricing | null {
    const row=this.store.read((db)=>db.prepare('SELECT * FROM model_pricings WHERE channel_model_id=? AND effective_at<=? ORDER BY effective_at DESC,revision DESC LIMIT 1').get(channelModelId,at)) as Record<string,unknown>|undefined;
    return row?this.#fromRow(row):null;
  }

  estimate(pricing: ModelPricing, usage: ModelUsage): number | null {
    if(!Number.isSafeInteger(usage.inputTokens)||!Number.isSafeInteger(usage.outputTokens))return null;
    const input=BigInt(usage.inputTokens!),output=BigInt(usage.outputTokens!);
    const cached=BigInt(Math.min(input>BigInt(Number.MAX_SAFE_INTEGER)?Number.MAX_SAFE_INTEGER:Number(input),Math.max(0,Number(usage.cachedInputTokens??0))));
    const regular=input-cached;
    const cachedRate=pricing.cachedInputMicrosPerMillion===null?BigInt(pricing.inputMicrosPerMillion):BigInt(pricing.cachedInputMicrosPerMillion);
    const total=regular*BigInt(pricing.inputMicrosPerMillion)+cached*cachedRate+output*BigInt(pricing.outputMicrosPerMillion);
    const micros=(total+999_999n)/1_000_000n;
    return micros<=BigInt(Number.MAX_SAFE_INTEGER)?Number(micros):null;
  }

  #fromRow(row:Record<string,unknown>):ModelPricing{return {channelModelId:String(row.channel_model_id),revision:Number(row.revision),currency:String(row.currency),
    inputMicrosPerMillion:Number(row.input_micros_per_million),outputMicrosPerMillion:Number(row.output_micros_per_million),
    cachedInputMicrosPerMillion:row.cached_input_micros_per_million===null?null:Number(row.cached_input_micros_per_million),effectiveAt:Number(row.effective_at),createdAt:Number(row.created_at)};}
}
