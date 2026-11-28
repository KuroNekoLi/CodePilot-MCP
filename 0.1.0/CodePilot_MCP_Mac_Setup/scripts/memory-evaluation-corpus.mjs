// Entirely fictional, deterministic benchmark. Topic groups are split before
// evaluation; this is authored ground truth, not independent human review.
const topics=[
["parcel","Parcel Dispatch","包裹派送","延誤通知","ParcelDispatcher","/parcel/dispatch","Notify recipient when dispatch is delayed."],
["garden","Garden Irrigation","花園灌溉","土壤濕度","GardenIrrigator","/garden/water","Water only when soil moisture falls below threshold."],
["library","Library Reservation","圖書預約","預約取消","LibraryReservation","/library/reserve","Cancel unclaimed reservations after expiry."],
["music","Music Archive","音樂典藏","音軌校驗","MusicArchive","/music/archive","Validate audio checksums before archiving tracks."],
["clinic","Clinic Appointment","門診預約","時段衝突","ClinicScheduler","/clinic/slots","Prevent overlapping appointment slots."],
["museum","Museum Inventory","博物館清冊","藏品盤點","MuseumInventory","/museum/count","Reconcile artifact counts against inventory."],
["weather","Weather Station","氣象測站","雨量校正","WeatherStation","/weather/calibrate","Calibrate rain measurements against a reference gauge."],
["theatre","Theatre Seating","劇院座位","座位保留","TheatreSeating","/theatre/hold","Release unpaid seat holds after expiration."],
["orchard","Orchard Harvest","果園採收","成熟度檢查","OrchardHarvest","/orchard/inspect","Inspect ripeness before harvest."],
["ferry","Ferry Schedule","渡輪班表","航班改期","FerryScheduler","/ferry/reschedule","Notify passengers when sailing is rescheduled."]
];
export function evaluationCorpus(size=1000,seed=73425){
 const corpus=[],queries=[],aliases=[];
 for(const [i,t] of topics.entries()){
  const [id,en,zh,action,symbol,uri,description]=t;
  const primary="m-"+id,secondary=primary+"-guide",split=i<7?"tuning":"held_out";
  const add=(mid,title,body,extra={})=>corpus.push({id:mid,project:"fixture",title,body,...extra});
  add(primary,en+" "+zh,zh+" "+action+"。 "+description+" "+symbol+" "+uri);
  add(secondary,en+" Guide",zh+" 操作指南。 "+description);
  add("hidden-"+id,en+" Hidden",symbol+" private branch",{scope:"branch",branch:"other"});
  add("foreign-"+id,en+" Foreign",symbol,{project:"foreign"});
  aliases.push({canonical:en,alias:zh,locale:"zh-Hant",status:"approved"});
  const q=(n,text,category,relevant,expansions=[],exact=false)=>queries.push({id:id+"-"+n,group:id,split,project:"fixture",text,category,relevant,expansions,exact});
  const both={[primary]:3,[secondary]:2},one={[primary]:3};
  q(1,en,"english_keyword",both);
  q(2,en+" Guide","english_keyword",{[secondary]:3,[primary]:1});
  q(3,zh+"如何進行"+action+"？","chinese",one,[en+" "+action]);
  q(4,action,"chinese",one);
  q(5,"How can we "+description.toLowerCase().replace(/\.$/,"")+"?","english_natural",both,[en]);
  q(6,symbol,"symbol",one,[],true);
  q(7,uri,"symbol",one,[],true);
  q(8,zh+" "+en,"mixed",both);
  q(9,action+" "+symbol,"mixed",one);
  q(10,"UNRELATED_VOID_"+id.toUpperCase(),"no_answer",{});
 }
 // Explicit lifecycle sentinels are additional negative queries, not positive labels.
 for(const status of ["candidate","rejected","superseded","stale"]){
  corpus.push({id:"hidden-"+status,project:"fixture",title:"LIFECYCLE_"+status.toUpperCase(),body:"Synthetic hidden record",status});
  queries.push({id:"negative-"+status,group:"lifecycle",split:"security",project:"fixture",text:"LIFECYCLE_"+status.toUpperCase(),category:"no_answer",relevant:{},expansions:[],exact:false});
 }
 queries.push({id:"negative-foreign",group:"lifecycle",split:"security",project:"fixture",text:"FOREIGN_ONLY_729",category:"no_answer",relevant:{},expansions:[],exact:false});
 corpus.push({id:"foreign-only",project:"foreign",title:"FOREIGN_ONLY_729",body:"Synthetic foreign record"});
 let state=seed>>>0;
 const noise=["General Ledger Archive","Classroom Supplies","Maintenance Window","Cafeteria Menu","Laboratory Equipment","公共設施維護","Reading Schedule"];
 while(corpus.length<size){
  state=(Math.imul(state,1664525)+1013904223)>>>0;
  const i=corpus.length;corpus.push({id:"noise-"+i,project:state%5===0?"foreign":"fixture",title:noise[state%noise.length]+" "+i,body:"Synthetic administrative record and generic review."});
 }
 return {corpus,queries,aliases};
}
