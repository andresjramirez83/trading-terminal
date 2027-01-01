import test from 'node:test';
import assert from 'node:assert/strict';
test('new scanner database warms all lists and equities without sending backfill',async()=>{
  Object.assign(process.env,{PUSHOVER_USER_KEY:'fake',PUSHOVER_APP_TOKEN:'fake',APCA_API_KEY_ID_PAPER:'fake',APCA_API_SECRET_KEY_PAPER:'fake'});
  const {main}=await import('../scripts/sweep-phone.mjs');
  const original=global.fetch;
  global.fetch=async url=>{
    const p=new URL(url).pathname;
    const responses={
      '/app-state/alpaca/manual-watchlist':{symbols:['A']},
      '/app-state/alpaca/user-watchlists':{watchlists:[{symbols:['B']}]},
      '/backend-alerts/status':{selected_symbols:[],config:{notify_phone:true}},
      '/scanner/cache':{all_data:{}},
      '/v2/assets':[{symbol:'C'}],
      '/v2/stocks/bars':{bars:{}}
    };
    assert.ok(p in responses);
    return Response.json(responses[p]);
  };
  try{assert.equal(await main(':memory:',true),3)}finally{global.fetch=original}
});
