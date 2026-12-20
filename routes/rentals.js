/* Silk Road GH — independent Rentals experience */
.rent-page {
  --rent-ink:#1d1c19; --rent-muted:#77736b; --rent-gold:#d9a842;
  max-width:1380px; margin:0 auto; padding:24px clamp(14px,3.5vw,46px) 44px;
  color:var(--rent-ink); background:#f5f2ec; box-sizing:border-box;
}
.rent-hero {
  position:relative; isolation:isolate; overflow:hidden; min-height:350px;
  display:flex; align-items:center; justify-content:space-between; gap:30px;
  padding:clamp(30px,5vw,64px); border-radius:18px;
  color:#fff; background:
    radial-gradient(ellipse at 80% 10%,rgba(220,173,72,.2),transparent 36%),
    linear-gradient(115deg,#0d0d0d 0%,#171613 58%,#292117 100%);
  border:1px solid #292720; box-shadow:0 18px 42px rgba(20,17,10,.12);
}
.rent-hero::before {
  content:""; position:absolute; z-index:-1; width:390px; height:390px;
  right:10%; top:-210px; border:1px solid rgba(226,181,88,.18); border-radius:50%;
  box-shadow:0 0 0 38px rgba(226,181,88,.025),0 0 0 78px rgba(226,181,88,.02);
}
.rent-hero-copy { max-width:700px; }
.rent-kicker,.rent-overline {
  display:block; color:#a87925; font-size:10px; font-weight:850;
  letter-spacing:.19em; text-transform:uppercase;
}
.rent-kicker { color:#e4b653; }
.rent-hero h1 {
  max-width:650px; margin:17px 0 15px; color:#fff;
  font:500 clamp(40px,5.2vw,70px)/.99 var(--sr-display,"Iowan Old Style",Georgia,serif);
  letter-spacing:-.045em;
}
.rent-hero-copy>p { max-width:540px; margin:0; color:#c8c3b9; font-size:15px; line-height:1.7; }
.rent-hero-points { display:flex; flex-wrap:wrap; gap:10px 20px; margin-top:27px; }
.rent-hero-points span { color:#e2d9c7; font-size:10px; font-weight:700; letter-spacing:.09em; text-transform:uppercase; }
.rent-hero-mark { display:flex; flex-direction:column; align-items:center; gap:14px; margin-right:2%; }
.rent-mark-ring {
  width:clamp(110px,15vw,190px); aspect-ratio:1; display:grid; place-items:center;
  border:1px solid rgba(226,181,88,.55); border-radius:50%; color:#e6b653;
  font:500 clamp(58px,8vw,100px)/1 var(--sr-display,Georgia,serif);
  box-shadow:inset 0 0 0 12px rgba(226,181,88,.035),0 0 60px rgba(226,181,88,.07);
}
.rent-mark-caption { color:#b99a5e; font-size:9px; letter-spacing:.24em; font-weight:800; }
.rent-intro { display:flex; justify-content:space-between; align-items:end; gap:20px; padding:39px 2px 20px; }
.rent-intro h2,.rent-results-heading h2 {
  margin:7px 0 5px; color:#1d1c19; font:500 clamp(27px,3.2vw,39px)/1.1 var(--sr-display,Georgia,serif);
  letter-spacing:-.025em;
}
.rent-intro p { margin:0; color:#77736b; font-size:13px; line-height:1.6; }
.rent-tabs { display:flex; gap:5px; padding:5px; border:1px solid #e5dfd4; border-radius:10px; background:#fff; }
.rent-tabs button {
  border:0; border-radius:7px; padding:11px 16px; color:#625e56; background:transparent;
  font:700 12px inherit; cursor:pointer;
}
.rent-tabs button.active { color:#17130b; background:#e2ad43; }
.rent-alert { margin:14px 0; padding:13px 16px; border-radius:10px; font-size:13px; line-height:1.5; }
.rent-alert.error { color:#8e3038; background:#fff0ef; border:1px solid #f0cfcc; }
.rent-alert.success { color:#276a4b; background:#edf7f0; border:1px solid #cce5d3; }
.rent-tools { display:flex; align-items:center; justify-content:space-between; gap:18px; padding:15px 0 18px; border-top:1px solid #e5dfd4; }
.rent-search { display:flex; align-items:center; gap:10px; width:min(100%,360px); padding:0 14px; height:44px; background:#fff; border:1px solid #e4ded3; border-radius:9px; color:#987027; }
.rent-search>span { font-size:24px; line-height:1; }
.rent-search input { width:100%; border:0; outline:0; color:#24221e; background:transparent; font:13px inherit; }
.rent-category-list { display:flex; gap:7px; overflow:auto; scrollbar-width:none; }
.rent-category-list button { flex:none; padding:10px 14px; border:1px solid #e2ddd3; border-radius:30px; background:#fff; color:#625e56; font-size:11px; font-weight:700; cursor:pointer; }
.rent-category-list button.active { color:#fff; border-color:#1a1a1a; background:#1a1a1a; }
.rent-results-heading { display:flex; align-items:end; justify-content:space-between; gap:16px; margin:17px 0 17px; }
.rent-results-heading>span { color:#77736b; font-size:11px; }
.rent-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:19px; }
.rent-card { min-width:0; overflow:hidden; border:1px solid #e7e1d7; border-radius:13px; background:#fff; box-shadow:0 6px 22px rgba(24,20,13,.045); transition:transform .2s,border-color .2s,box-shadow .2s; }
.rent-card:hover { transform:translateY(-3px); border-color:#d9b66e; box-shadow:0 14px 30px rgba(24,20,13,.09); }
.rent-card-photo { position:relative; display:block; width:100%; height:235px; padding:0; overflow:hidden; border:0; background:linear-gradient(145deg,#eeeae2,#e3ded4); cursor:pointer; }
.rent-card-photo img { display:block; width:100%; height:100%; object-fit:cover; transition:transform .35s; }
.rent-card:hover .rent-card-photo img { transform:scale(1.035); }
.rent-photo-tag { position:absolute; left:12px; bottom:12px; padding:6px 9px; border:1px solid #ffffff55; border-radius:5px; color:#fff; background:#111c; font-size:9px; font-weight:800; letter-spacing:.1em; text-transform:uppercase; }
.rent-no-photo { display:grid; place-items:center; width:100%; height:100%; color:#a58a52; font:600 18px/1.7 var(--sr-display,Georgia,serif); letter-spacing:.12em; text-align:center; }
.rent-card-body { padding:17px; }
.rent-card-title { display:flex; justify-content:space-between; align-items:start; gap:8px; }
.rent-card-title h3 { margin:0; color:#25231f; font-size:16px; line-height:1.35; }
.rent-card-title>span { flex:none; color:#91691e; font-size:8px; font-weight:850; letter-spacing:.13em; }
.rent-card-condition { min-height:18px; margin:8px 0 17px; color:#77736b; font-size:11px; }
.rent-card-bottom { display:flex; align-items:center; justify-content:space-between; gap:10px; padding-top:13px; border-top:1px solid #eee9e0; }
.rent-card-bottom>div { display:flex; flex-direction:column; gap:2px; }
.rent-card-bottom strong { color:#93691c; font-size:16px; }
.rent-card-bottom small { color:#8a857c; font-size:10px; }
.rent-btn { display:inline-flex; justify-content:center; align-items:center; gap:9px; min-height:41px; padding:10px 16px; border:1px solid transparent; border-radius:8px; font-size:11px; font-weight:800; cursor:pointer; transition:background .18s,border-color .18s,transform .18s; }
.rent-btn:disabled { opacity:.48; cursor:not-allowed; transform:none!important; }
.rent-btn:not(:disabled):hover { transform:translateY(-1px); }
.rent-btn.gold { color:#17120a; background:#e2ad43; border-color:#d49b2e; }
.rent-btn.gold:hover { background:#f0bf5a; }
.rent-btn.dark { color:#f5f2ec; background:#1b1b1b; border-color:#1b1b1b; }
.rent-btn.dark:hover { background:#303030; }
.rent-btn.danger { color:#fff; background:#8c3438; border-color:#8c3438; }
.rent-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; min-height:230px; padding:30px; border:1px dashed #d9d2c6; border-radius:13px; background:#fbfaf7; text-align:center; }
.rent-empty-icon { color:#b88a35; font-size:35px; }
.rent-empty h3 { margin:12px 0 5px; color:#292722; font:500 25px var(--sr-display,Georgia,serif); }
.rent-empty p { max-width:450px; margin:0 0 15px; color:#77736b; font-size:12px; line-height:1.6; }
.rent-empty .rent-btn { margin:4px; }
.rent-detail { margin:27px 0 35px; padding:20px; border:1px solid #e4ded3; border-radius:15px; background:#fff; box-shadow:0 12px 34px rgba(26,22,14,.06); }
.rent-back { margin:0 0 17px; padding:0; border:0; color:#8c641d; background:transparent; font-size:12px; font-weight:800; cursor:pointer; }
.rent-detail-layout { display:grid; grid-template-columns:minmax(0,1fr) minmax(320px,.9fr); gap:clamp(20px,4vw,48px); }
.rent-detail-image { min-height:390px; overflow:hidden; border-radius:11px; background:#eeeae2; }
.rent-detail-image img { display:block; width:100%; height:100%; min-height:390px; object-fit:cover; }
.rent-detail-content { padding:7px 0; }
.rent-detail-content h2 { margin:9px 0 13px; color:#201f1c; font:500 clamp(30px,4vw,45px)/1.05 var(--sr-display,Georgia,serif); }
.rent-availability { display:flex; align-items:flex-start; gap:8px; color:#766f63; font-size:11px; line-height:1.5; }
.rent-availability i { flex:none; width:7px; height:7px; margin-top:4px; border-radius:50%; background:#b48b42; }
.rent-availability.available i { background:#3e9a68; box-shadow:0 0 0 3px #3e9a6818; }
.rent-availability.unavailable i { background:#bd5360; }
.rent-description { margin:17px 0; color:#69645b; font-size:13px; line-height:1.7; }
.rent-detail-rate { margin:14px 0; color:#93691c; }
.rent-detail-rate strong { font-size:27px; }
.rent-detail-rate span { color:#77736b; font-size:12px; }
.rent-facts { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin:18px 0; }
.rent-facts>div { display:flex; flex-direction:column; gap:5px; padding:12px; border:1px solid #eee9e0; border-radius:8px; background:#fbfaf7; }
.rent-facts small { color:#8b857a; font-size:9px; font-weight:800; letter-spacing:.1em; }
.rent-facts b { color:#34312b; font-size:12px; }
.rent-booking-form { display:grid; gap:12px; padding:17px; border:1px solid #e9e2d6; border-radius:10px; background:#faf9f6; }
.rent-booking-form h3,.rent-payment-box h3 { margin:0; color:#292722; font:500 22px var(--sr-display,Georgia,serif); }
.rent-booking-form>label,.rent-payment-box>label,.rent-dispute label { display:grid; gap:7px; color:#514d45; font-size:11px; font-weight:750; }
.rent-booking-form input:not([type=checkbox]),.rent-booking-form select,.rent-payment-box input,.rent-dispute textarea {
  width:100%; min-height:42px; box-sizing:border-box; padding:10px 12px; border:1px solid #dcd6ca; border-radius:7px; outline:0; color:#24221e; background:#fff; font:13px inherit;
}
.rent-booking-form input:focus,.rent-booking-form select:focus,.rent-payment-box input:focus,.rent-dispute textarea:focus { border-color:#c99a3d; box-shadow:0 0 0 3px #e2ad4325; }
.rent-estimate { display:flex; justify-content:space-between; align-items:center; gap:10px; padding:12px 0; border-top:1px solid #e8e1d6; border-bottom:1px solid #e8e1d6; }
.rent-estimate span { color:#77736b; font-size:11px; }
.rent-estimate strong { color:#93691c; font-size:17px; text-align:right; }
.rent-disclaimer,.rent-payment-box p { margin:0; color:#817b70; font-size:10px; line-height:1.6; }
.rent-accountability { display:flex!important; align-items:flex-start; gap:9px!important; color:#5e594f!important; font-size:10px!important; line-height:1.6; font-weight:500!important; }
.rent-accountability input,.rent-check input { flex:none; margin-top:2px; accent-color:#bd8b2e; }
.rent-create { min-height:46px; font-size:12px; }
.rent-payment-box { display:grid; gap:11px; padding:15px; border:1px solid #d8c69e; border-radius:9px; background:#fffdf8; }
.rent-payment-actions { display:flex; flex-wrap:wrap; gap:8px; }
.rent-payment-actions p { flex-basis:100%; }
.rent-payment-note { margin-top:0!important; }
.rent-order-resume { display:flex; flex-wrap:wrap; align-items:center; gap:12px; margin:15px 0; padding:18px; border:1px solid #e3d5b6; border-radius:12px; background:#fffdf8; }
.rent-order-resume>div { flex:1 1 200px; }
.rent-order-resume h3 { margin:5px 0; color:#292722; }
.rent-order-resume p { margin:0; color:#77736b; font-size:12px; }
.rent-check { display:flex; align-items:center; gap:8px; color:#5c574d; font-size:11px; }
.rent-my { padding:12px 0 25px; }
.rent-booking-list { display:grid; gap:13px; }
.rent-booking { padding:19px; border:1px solid #e7e1d7; border-radius:12px; background:#fff; }
.rent-booking-head { display:flex; align-items:center; justify-content:space-between; gap:15px; }
.rent-booking-head h3 { margin:5px 0; color:#26231e; font:500 23px var(--sr-display,Georgia,serif); text-transform:capitalize; }
.rent-booking-head>strong { color:#93691c; }
.rent-booking-meta { display:flex; flex-wrap:wrap; gap:12px; margin:10px 0 15px; color:#77736b; font-size:11px; }
.rent-booking-actions { display:flex; flex-wrap:wrap; gap:8px; }
.rent-dispute { display:grid; gap:9px; max-width:550px; margin-top:17px; padding-top:15px; border-top:1px solid #eee9e0; }
.rent-dispute textarea { resize:vertical; }
.rent-dispute .rent-btn { justify-self:start; }
.rent-footer { display:flex; justify-content:space-between; align-items:center; gap:12px; margin-top:42px; padding:18px 0 0; border-top:1px solid #e2ddd3; }
.rent-footer>span { color:#91691e; font-size:9px; font-weight:850; letter-spacing:.16em; }
.rent-footer p { margin:0; color:#8a857c; font:italic 14px var(--sr-display,Georgia,serif); }
@media(max-width:900px) {
  .rent-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .rent-tools { align-items:stretch; flex-direction:column; }
  .rent-search { width:auto; }
  .rent-detail-layout { grid-template-columns:1fr; }
  .rent-detail-image,.rent-detail-image img { min-height:300px; max-height:430px; }
}
@media(max-width:600px) {
  .rent-page { padding:14px 12px 35px; }
  .rent-hero { min-height:300px; padding:28px 21px; border-radius:13px; }
  .rent-hero-mark { display:none; }
  .rent-hero h1 { font-size:43px; }
  .rent-hero-copy>p { font-size:13px; }
  .rent-hero-points { flex-direction:column; gap:7px; }
  .rent-intro { align-items:flex-start; flex-direction:column; padding:29px 2px 17px; }
  .rent-tabs { width:100%; box-sizing:border-box; }
  .rent-tabs button { flex:1; padding:11px 8px; }
  .rent-category-list { padding-bottom:4px; }
  .rent-grid { grid-template-columns:1fr 1fr; gap:10px; }
  .rent-card-photo { height:155px; }
  .rent-card-body { padding:11px; }
  .rent-card-title { display:block; }
  .rent-card-title h3 { font-size:13px; }
  .rent-card-title>span { display:inline-block; margin-top:5px; }
  .rent-card-condition { min-height:30px; margin:7px 0 10px; font-size:10px; }
  .rent-card-bottom { align-items:flex-start; flex-direction:column; }
  .rent-card-bottom strong { font-size:14px; }
  .rent-card-bottom .rent-btn { width:100%; padding:9px 8px; }
  .rent-results-heading { align-items:flex-start; }
  .rent-detail { padding:13px; }
  .rent-detail-image,.rent-detail-image img { min-height:230px; }
  .rent-facts { gap:7px; }
  .rent-footer { align-items:flex-start; flex-direction:column; }
}
@media(max-width:370px) {
  .rent-grid { grid-template-columns:1fr; }
  .rent-card-photo { height:210px; }
}


/* Listing details modal: opens immediately over the rental collection. */
.rent-modal-backdrop {
  position:fixed;
  inset:0;
  z-index:10000;
  display:flex;
  align-items:center;
  justify-content:center;
  padding:24px;
  box-sizing:border-box;
  overflow-y:auto;
  background:rgba(10,9,7,.76);
  backdrop-filter:blur(8px);
  -webkit-backdrop-filter:blur(8px);
}
.rent-detail {
  position:relative;
  width:min(1120px,100%);
  max-height:calc(100vh - 48px);
  max-height:calc(100dvh - 48px);
  box-sizing:border-box;
  overflow-y:auto;
  overscroll-behavior:contain;
  margin:0;
  border:1px solid #d8c69e;
  box-shadow:0 28px 90px rgba(0,0,0,.38);
  scrollbar-width:thin;
  scrollbar-color:#c7a45e #f4f0e8;
}
.rent-detail-toolbar {
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:14px;
  margin-bottom:15px;
}
.rent-detail-toolbar .rent-back { margin:0; }
.rent-modal-close {
  flex:none;
  display:grid;
  place-items:center;
  width:38px;
  height:38px;
  border:1px solid #e4ded3;
  border-radius:50%;
  color:#332d22;
  background:#faf8f3;
  font-size:26px;
  line-height:1;
  cursor:pointer;
  transition:background .18s,border-color .18s,transform .18s;
}
.rent-modal-close:hover {
  transform:rotate(90deg);
  border-color:#c99a3d;
  background:#f4ead4;
}
.rent-modal-close:focus-visible,.rent-back:focus-visible {
  outline:2px solid #c99a3d;
  outline-offset:3px;
}
@media(max-width:600px) {
  .rent-modal-backdrop {
    align-items:flex-start;
    padding:8px;
  }
  .rent-detail {
    width:100%;
    max-height:calc(100vh - 16px);
    max-height:calc(100dvh - 16px);
    padding:13px;
    border-radius:13px;
  }
  .rent-detail-layout { gap:16px; }
  .rent-detail-image,.rent-detail-image img {
    min-height:220px;
    max-height:290px;
  }
}

/* Keep request feedback inside the active listing dialog, above its form. */
.rent-modal-messages { position:sticky; top:-1px; z-index:3; margin:-2px -2px 14px; padding:2px; background:#fff; }
.rent-modal-messages .rent-alert { margin:0 0 8px; box-shadow:0 4px 14px rgba(20,16,10,.07); }
.rent-modal-messages .rent-alert:last-child { margin-bottom:0; }

.rent-payment-verified { margin:0; padding:12px; border:1px solid #cce5d3; border-radius:8px; color:#276a4b; background:#edf7f0; font-size:11px; line-height:1.6; }
