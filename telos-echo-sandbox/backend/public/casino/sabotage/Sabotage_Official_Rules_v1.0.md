# Sabotage — Official Rules

Tenebris signature table game · Version 1.0 · Playtest edition

Document entered: November 27, 2026 · 11:34 AM CST (America/Chicago). This records the current decisions; historical decision times are not inferred.

## The objective

Build the strongest poker hand while wagering on which seat will win. Every player competes for the ante pot and must back one seat in each of three separate betting rounds. You may back yourself, back a rival, or choose a different seat in a later round. Your earlier wagers cannot be moved. Sabotage and a private-card recovery exchange can change the final result.

## Equipment and hands

Use one standard 52-card deck, without Jokers or a separate numbered 1. Shuffle for each hand. The prototype seats one human and three computer rivals. Each player receives three personal cards: one exposed and two concealed. A player may inspect their own concealed cards. Four shared community cards turn over individually.

At showdown, each player uses the best five cards from their seven available cards: three personal and four community. There is no requirement to use all three personal cards. Suits do not break ties.

## Stakes and minimum buy-ins

Select the table stakes before dealing. All four seats use the same stakes, fixed throughout the hand.

| Table | Ante per player | Minimum backing wager per round | Chip choices per round | Minimum buy-in |
|---|---:|---:|---|---:|
| Low | 10 | 10 | 10, 20, 50 | 40 |
| Medium | 50 | 50 | 50, 100, 250 | 200 |
| High | 100 | 100 | 100, 200, 500 | 400 |

The minimum buy-in covers one ante and three minimum backing wagers. A larger buy-in permits larger wagers. Buy-ins must be whole multiples of the table minimum; the practice interface accepts up to 10,000,000 chips per seat.

Before a wager is accepted, reserve enough chips for every remaining compulsory betting round. For example, on a 10-minimum table, a player with 30 chips after the ante can wager only 10 in Round I: the other 20 must fund Rounds II and III. Larger chip choices that would consume reserved chips are unavailable.

A human player below the minimum buy-in between hands must use Table stakes to buy in again before dealing. Applying table setup explicitly resets all four practice balances to the chosen buy-in; existing carryover pools remain at the table. Computer rivals with insufficient chips refresh to the configured practice buy-in before the next hand. These are practice operations, not purchases or transfers of Sköl.

## Hand sequence

1. Each player pays the ante into the ante pot. Deal three personal cards to each player, one exposed and two concealed.
2. Reveal community card 1. Round I: every player backs one seat for an allowed wager.
3. Reveal community card 2. Round II: every player backs one seat again.
4. Sabotage: each player may target one eligible rival and one of that rival's three card positions, or decline to sabotage.
5. Recovery: each player may exchange one concealed personal card, or keep both.
6. Reveal community card 3, then reveal community card 4 separately. Both follow recovery.
7. Round III: every player places their final backing wager after the fourth community card is revealed.
8. Reveal concealed cards, compare best five-card hands, and settle the ante and all three backing pools separately.

There is no pass or fold in a backing round. Every player must wager at least the minimum on one seat. Passing is available only for sabotage; keeping both cards is available during recovery. A committed backing wager closes that player's turn for its round.

## Sabotage

The first sabotage actor rotates each hand, and actions proceed in that rotating seat order. Each player may sabotage once or decline. A player cannot target themselves. Each seat can be hit only once during a hand; a previously targeted seat is unavailable.

The saboteur chooses the rival, then the card position: exposed, concealed 1, or concealed 2. Choosing a concealed position does not reveal its value. Discard the targeted card and replace it randomly from the deck. An exposed card is discarded and replaced face-up. A concealed card is discarded and replaced face-down; only its holder can inspect the replacement. The public table record identifies the actor, victim and position, without disclosing concealed values. Publicly exposed discards stay known; concealed discards stay private.

Sabotage may improve a rival's hand. It provides no guaranteed damage. Players need not state their motives. There is no guard, undo or separate spite mechanic, and community cards cannot be sabotaged.

## Recovery

After all sabotage resolves, every player may exchange one of their two concealed personal cards, or keep both. The discard occurs before the random replacement is known. The exchange remains private. Recovery may exchange a new concealed card received through sabotage; it cannot replace the exposed card. No second recovery exchange is allowed.

## Four separate pots

The best final hand wins the ante pot. A player's own ante is included in that pot; a successful hand wins the other players' antes as well. Winning the hand does not require backing yourself.

Round I, Round II and Round III each have their own backing pool. A round's winning wagers are those that backed a final winning seat. Divide that round's whole pool among its winning bettors in proportion to their winning stakes. Returns include the winning stake; do not add that stake a second time. Losing wagers stay in the pool and are not refunded.

Example: your 10 chips are the only wager backing the eventual winner, while other players contribute 90 on other seats. You receive the 100-chip pool, for a profit of 90. If everyone backs the winner and there is no carryover, each receives only their stake back.

If nobody backed any final winner in a round, carry the entire pool into the same numbered round of the next hand. There is no refund. Carryover chips retain their numerical value if stakes change between hands. Reset practice clears carryovers only after confirmation.

## Ties and whole-chip settlement

Compare the complete five-card ranking and all relevant kickers. Exactly tied best hands split the ante equally. Backing any tied winning seat counts as a winning wager. Each round's pool is shared across all winning stakes proportionally, rather than assigning an equal pool share to each tied seat.

For indivisible chips, first pay each exact proportional share rounded down, then allocate remaining chips by largest fractional remainder. Equal remainders use rotating seat order, beginning with that hand's first seat. Suits never resolve a tie.

## Poker ranking, highest first

Royal flush; straight flush; four of a kind; full house; flush; straight; three of a kind; two pair; one pair; high card. Ace is high except in the A–2–3–4–5 straight. Standard five-card kickers apply, even though seven cards are available for selection.

## Payout previews and chip placement

Choose a chip in the tray and tap a seat or its Back button to commit the wager. Wagers appear as compact Tenebris chip stacks beside the backed hand. Tap a stack to inspect bettors and rounds. Where a hand has no stack, tap Return to see its potential payout.

During an open betting round, a quote includes your selected proposed wager and the chips currently in that round's pool. It shows total return and profit if that seat is the sole final winner. The quote changes as wagers enter and becomes fixed once the round closes. Tied winners may alter the split. Quotes are pool arithmetic, not displayed winning odds or a guaranteed return. Before anyone else has contributed, an early quote can show only your stake back.

Closed-round records show the potential return for your committed wager. Final settlement is authoritative. Other players' wagers remain public; concealed cards remain private until showdown.

## Prototype operation and scope

The private prototype uses practice chips with no cash value, zero house commission, and baseline computer opponents. It does not alter Telōs's network-wide spending limits, chip conversion policy or casino eligibility rules. These Low/Medium/High table tiers are for this game; they do not define the Sivaad high-limit casino's eventual table limits.

Computer decisions use their own private cards, exposed cards, known public discards and the visible community board. They do not inspect opponents' concealed cards or the future deck. Concealed targeting selects a position without inspecting its value. Computer play is a baseline for testing, not an optimal betting model.

Dealer cues and animations resolve wagers, card reveals, sabotage, recovery and showdown in order. Game actions are unavailable while those sequences run. Skip animation moves to the next decision without changing the result. Reduced-motion preferences shorten transitions and remove motion.

Settled balances and up to 200 hand records save in the same browser. Reloading an unfinished hand restores the last settled session. Export hands downloads a CSV of human stakes, returns and net outcomes. Reset practice requires confirmation and clears local stacks, carryovers and saved history.

## Revision record

Version 1.0 — entered November 27, 2026 · 11:34 AM CST (America/Chicago). Adopts the name Sabotage; four community cards and best five of seven; mandatory backing in three rounds; exposed or concealed sabotage; one private recovery exchange; stakes tiers and reserve-backed minimum buy-ins; separate pools; payout previews; compact chip placement and paced dealer transitions. Earlier prototype source remains in version history. This edition records the agreed playtest rules, not evidence of a live multiplayer casino.
