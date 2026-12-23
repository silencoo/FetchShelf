import { useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { fetchJson, headerOptions } from "./legacy/runtime";
import { state } from "./legacy/state";
import "./trash.css";

export const TRASH_CHANGE = "fetchshelf:trash";
type Target = { account: string; entire?: boolean; posts?: string[]; paths?: string[] };
export type TrashChange = { target?: Target; ids: string[] };
type Preview = { name: string; size: number; count: number; monitor: string };
type Entry = Preview & {
  id: string; created: number; platform: string; pending: boolean;
  cover: string; reclaim: number; kind: string; caption: string;
};

export function BinIcon({restore=false}: {restore?:boolean}) {
  return <svg className="bin-icon" width="18" height="18" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={restore ? "M9 5 3 11l6 6M3 11h12a6 6 0 0 1 6 6v2" :
      "M3 6h18M9 6V3h6v3M5 6l1 14q0 1 1 1h10q1 0 1-1l1-14M10 10v7m4-7v7"}/>
  </svg>;
}

function bytes(n:number) {
  const unit = Math.min(4, Math.floor(Math.log(Math.max(1,n))/Math.log(1024)));
  return Number((n/1024**unit).toFixed(2))+" "+["B","KB","MB","GB","TB"][unit];
}
function errorText(error:unknown) {
  return error instanceof Error ? error.message : "操作失败，请重试";
}

async function send<T>(action:string, body:object): Promise<T> {
  return fetchJson("/ui/api/trash/"+action, {
    method:"POST", headers:headerOptions(true), body:JSON.stringify(body),
  });
}
function changed(detail:TrashChange) {
  state.accountBoardDirty = true;
  window.dispatchEvent(new CustomEvent(TRASH_CHANGE, {detail}));
}

function confirmTrash(title:string, subject:string, description:string, button:string) {
  const dialog=document.createElement("dialog");
  dialog.className="bin-dialog";
  dialog.setAttribute("aria-label",title);
  const root=createRoot(dialog);
  document.body.append(dialog);
  return new Promise<boolean>(resolve=>{
    dialog.onclose=()=>{
      resolve(dialog.returnValue==="accept");
      root.unmount();
      dialog.remove();
    };
    flushSync(() => root.render(<form method="dialog">
      <h3>{title}</h3>
      <strong>{subject}</strong>
      <p>{description}</p>
      <div><button value="cancel" autoFocus>取消</button><button value="accept">{button}</button></div>
    </form>));
    dialog.showModal();
  });
}

export async function moveToTrash(target: Target, { confirm = !target.posts } = {}) {
  if (confirm) {
    const item = await send<Preview>("preview",target);
    const summary = item.name+" · "+item.count+" 件作品 · "+bytes(item.size);
    const description = target.entire
      ? (item.monitor==="enabled" ? "隐藏全部作品并暂停采集，恢复后继续监控。" : "隐藏全部作品，保留原有监控状态。")
      : target.posts ? "仅移入所选作品，图集和实况将整组移入。账号监控状态不变。"
      : "将移入所选文件所属的完整作品，包括图集和实况配对文件。";
    if (!await confirmTrash(target.entire?"将整个账号移入回收站？":"将所选作品移入回收站？",
      summary, description+"本地文件会保留，可在回收站恢复。","移入回收站")) return false;
  }
  const {ids}=await send<{ids:string[]}>("move",target);
  changed({target,ids});
  return true;
}

export async function restoreTrash(ids:string[]) {
  await send("restore",{ids});
  changed({ids});
}

const labels: Record<string,string> = {account:"账号",video:"视频",images:"图集",live:"实况"};
const kinds = ["全部","作品","账号"];
function TrashPanel() {
  const [items,setItems]=useState<Entry[]>([]);
  const [filter,setFilter]=useState(0);
  const [big,setBig]=useState(false);
  const [picked,setPicked]=useState(new Set<string>());
  const [loading,setLoading]=useState(true);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const [page,setPage]=useState(1);
  const records=items.filter(r=>!filter || (filter===2)===(r.kind==="account"));
  if (big) records.sort((a,b)=>b.size-a.size);
  const pages=Math.max(1,Math.ceil(records.length/40));
  const current=Math.min(page,pages);
  const rows=records.slice((current-1)*40,current*40);
  const accounts=items.filter(r=>r.kind==="account").length;
  const chosen=records.filter(r=>picked.has(r.id));
  const reclaim=(group:Entry[])=>group.reduce((n,r)=>n+r.reclaim,0);
  function select(ids:string[],on:boolean) {
    const next=new Set(picked);
    ids.forEach(id=>on?next.add(id):next.delete(id));
    setPicked(next);
  }
  async function load() {
    setError("");setLoading(true);
    try {
      const result=await fetchJson("/ui/api/trash",{headers:headerOptions(false)});
      setItems(result.items);setPicked(new Set());
    } catch(e){setError(errorText(e))}
    finally{setLoading(false)}
  }
  useEffect(()=>{void load()},[]);
  async function act(group:Entry[],purge=false) {
    const ids=group.map(r=>r.id);
    const subject=group.length===1?"「"+(group[0].caption||group[0].name)+"」":group.length+" 项";
    setLoading(true);setMessage("");setError("");
    try {
      if (purge) {
        const total=group.reduce((n,r)=>n+r.count,0);
        if (!await confirmTrash("永久删除"+subject+"？",total+" 件作品 · 预计释放 "+bytes(reclaim(group)),
          "所选本地媒体文件将永久删除，无法恢复。账号包含先前单独移入的作品。自动采集将继续跳过已删除项。","永久删除")) return;
        await send("purge",{ids,confirm:true});
        changed({ids});
      } else {
        await restoreTrash(ids);
      }
      setMessage((purge?"已永久删除":"已恢复")+subject);
      await load();
    } catch(e){await load(); setError(errorText(e))}
    finally{setLoading(false)}
  }
  const checked=rows.filter(r=>picked.has(r.id)).length;
  return <div className="bin-workspace">
    <header><h2>回收站</h2>
      <button className="btn ghost bin-danger" disabled={loading||!items.length} onClick={()=>act(items,true)}>
        <BinIcon/>清空回收站
      </button>
    </header>
    <p>预计可释放 <strong>{bytes(reclaim(items))}</strong> · 仅永久删除后释放空间</p>
    <div className="bin-tools">
      <div className="bin-tabs">{kinds.map((kind,i)=>
        <button key={kind} aria-pressed={filter===i} onClick={()=>{setFilter(i);setPage(1);setPicked(new Set())}}>
          {kind} {[items.length,items.length-accounts,accounts][i]}
        </button>)}</div>
      <button className="btn ghost" onClick={()=>{setBig(!big);setPage(1)}}>{big?"大小优先 ↓":"最近移入 ↓"}</button>
      <button className="btn ghost" disabled={loading} onClick={()=>{setMessage("");void load()}}>刷新</button>
    </div>
    {chosen.length>0&&<div className="bin-bulk">
      <span>已选 {chosen.length} 项 · {bytes(reclaim(chosen))}</span>
      <button className="btn ghost" disabled={loading||chosen.some(i=>i.pending)} onClick={()=>act(chosen)}>恢复所选</button>
      <button className="btn ghost bin-danger" disabled={loading} onClick={()=>act(chosen,true)}>永久删除</button>
    </div>}
    <div role="status" className={error?"bin-danger":""}>{error||(loading?"处理中…":message)}</div>
    <div className="bin-row bin-head">
      <label><input type="checkbox" aria-label="选择本页" disabled={!rows.length||loading}
        checked={!!rows.length&&checked===rows.length} ref={el=>{if(el) el.indeterminate=checked>0&&checked<rows.length}}
        onChange={e=>select(rows.map(i=>i.id),e.target.checked)}/></label>
      <span>作品 / 账号</span><span>类型</span><span>大小</span><span>移入时间</span><span>操作</span>
    </div>
    {rows.map(item=>{
      const isAccount=item.kind==="account";
      const name=item.caption||item.name;
      const date=new Date(item.created).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
      return <div className="bin-row" key={item.id}>
        <label><input type="checkbox" aria-label={"选择"+name} disabled={loading}
          checked={picked.has(item.id)} onChange={e=>select([item.id],e.target.checked)}/></label>
        <div className="bin-title">
          <span className={isAccount?"bin-round":""}>
            {item.cover?<img alt="" loading="lazy" src={"/ui/api/feed/thumb?w=128&path="+encodeURIComponent(item.cover)}
              onError={e=>{e.currentTarget.hidden=true}}/>:null}
          </span>
          <div><strong title={name}>{name}</strong>
            <small>{isAccount?item.count+" 件作品":"@"+item.name} · {item.platform==="douyin"?"抖音":item.platform}
              {item.monitor==="enabled"?" · 监控已暂停":""}{item.pending?" · 删除未完成，请重试":""}</small>
            <small className="bin-compact">{labels[item.kind]} · {bytes(item.size)} · {date}</small>
          </div>
        </div>
        <span>{labels[item.kind]}</span><span>{bytes(item.size)}</span><span>{date}</span>
        <div className="bin-controls">
          <button disabled={item.pending||loading} onClick={()=>act([item])}><BinIcon restore/>恢复</button>
          <button className="bin-danger" title="永久删除" aria-label={"永久删除"+name}
            disabled={loading} onClick={()=>act([item],true)}><BinIcon/></button>
        </div>
      </div>;
    })}
    {!loading&&!error&&!rows.length&&<p className="bin-empty">暂无回收项目</p>}
    {pages>1&&<div className="bin-pager">
      <button className="btn ghost" disabled={current===1} onClick={()=>setPage(current-1)}>上一页</button>
      <span>{current} / {pages}</span>
      <button className="btn ghost" disabled={current>=pages} onClick={()=>setPage(current+1)}>下一页</button>
    </div>}
  </div>
}
let root: Root | undefined;
let revision=0;
export function showTrash(){
  root??=createRoot(document.getElementById("panel-trash")!);
  root.render(<TrashPanel key={++revision}/>);
}
