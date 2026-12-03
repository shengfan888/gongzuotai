import Decimal from 'decimal.js';
import { z } from 'zod';
import { invariant } from './contracts';

const amount=z.number().int().min(0).max(1_000_000_000_000);
export const pricingRuleSchema=z.object({
  method:z.enum(['fixed','per_person','capacity','tiered']),
  billable_headcount:z.number().int().min(1).max(10000),
  unit_price_minor:amount.nullable(),
  capacity_per_unit:z.number().int().min(1).max(10000).optional(),
  periods:z.number().int().min(1).max(365).default(1),
  fixed_fee_minor:amount.default(0),
  discount_basis_points:z.number().int().min(0).max(10000).default(0),
  tiers:z.array(z.object({from:z.number().int().positive(),unit_price_minor:amount}).strict()).max(30).default([]),
}).strict();
export type PricingRule=z.infer<typeof pricingRuleSchema>;

/** Whole-volume tiers use the explicitly selected billable count, never registration counts. */
export function estimateRule(input:unknown){
  const rule=pricingRuleSchema.parse(input);
  let quantity=new Decimal(rule.method==='fixed'?1:rule.billable_headcount);
  let price=rule.unit_price_minor;
  const reasons:string[]=[];
  if(rule.method==='capacity'){
    invariant(rule.capacity_per_unit,'请填写每桌、每间或每车的实际容纳人数。');
    quantity=quantity.div(rule.capacity_per_unit).ceil();
    reasons.push(`${rule.billable_headcount} 人 ÷ 每单位 ${rule.capacity_per_unit} 人，向上取整为 ${quantity} 单位。`);
  }
  if(rule.method==='tiered'){
    invariant(rule.tiers.length>0&&rule.tiers[0].from===1,'阶梯价格必须从 1 人起。');
    for(let i=1;i<rule.tiers.length;i++)invariant(rule.tiers[i].from>rule.tiers[i-1].from,'阶梯起点必须递增且不能重复。');
    const tier=rule.tiers.filter(t=>t.from<=rule.billable_headcount).at(-1)!;
    price=tier.unit_price_minor;
    reasons.push(`按整单人数档位 ${tier.from} 人起计价，不按分段累进计算。`);
  }
  quantity=quantity.times(rule.periods);
  const known=new Decimal(rule.fixed_fee_minor).plus(price===null?0:quantity.times(price));
  const total=known.times(new Decimal(10000-rule.discount_basis_points).div(10000)).toDecimalPlaces(0,Decimal.ROUND_HALF_UP);
  invariant(total.lte(1_000_000_000_000),'估算金额超出支持范围。');
  return {quantity:quantity.toFixed(),billable_headcount:rule.billable_headcount,total_minor:total.toNumber(),missing_prices:price===null?1:0,unit_price_minor:price,reasons,pricing_rule:rule,source:'user_assumption',confirmed:false};
}

