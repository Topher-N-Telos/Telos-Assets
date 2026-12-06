// Retire the erroneous casino slot table while preserving existing practice balances.
export function retireSlotTable(state){
 if(state?.game!=='slots')return state;
 const round=state.round;
 if(round?.kind==='slots'&&round.phase==='rolling'&&Number.isFinite(round.returned)&&round.returned>=0)state.wallet[state.world]+=round.returned;
 return {...state,game:'blackjack',round:null,bets:{},history:[],message:'Place your chips on the felt, then deal.'};
}
