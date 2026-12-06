export const rates={individual:10,pair:4.5,third:1.75,half:.8,parity:.8,exacta:135,trifecta:1600,jackpot:135};
export function valid(b){return !!b && Object.hasOwn(rates,b.type)&&Number.isInteger(b.stake)&&b.stake>=(b.type==='jackpot'?5:20)&&b.stake<=200&&b.stake%(b.type==='jackpot'?5:20)===0&&(b.type==='jackpot'||(Array.isArray(b.numbers)&&b.numbers.length>0&&b.numbers.every(n=>Number.isInteger(n)&&n>=1&&n<=12)))&&(['exacta','trifecta','jackpot'].includes(b.type)||Number.isInteger(b.ring)&&b.ring>=0&&b.ring<3);}
export function wins(b,r){if(b.type==='jackpot')return r[0]===r[1]&&r[1]===r[2];if(b.type==='exacta'||b.type==='trifecta')return b.numbers.every((n,i)=>n===r[i]);return b.numbers.includes(r[b.ring]);}
export function settle(bets,r){return bets.map(b=>({...b,returned:wins(b,r)?b.stake*(1+rates[b.type]):0}));}
export function random12(){let a=new Uint32Array(1);do{crypto.getRandomValues(a);}while(a[0]>=4294967292);return a[0]%12+1;}
