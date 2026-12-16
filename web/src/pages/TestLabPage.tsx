import { useCallback, useEffect, useState } from "react";
import { api, getToken } from "../api";
import type { Notify } from "../App";
import { Pager, usePaging } from "../components/Pager";
import type { DesktopMachine, DesktopRun } from "../testlab-types";
import type { Project } from "../types";

export function TestLabPage({notify}:{notify:Notify}){
 const [machines,setMachines]=useState<DesktopMachine[]>([]);
 const [runs,setRuns]=useState<DesktopRun[]>([]);
 const [projects,setProjects]=useState<Project[]>([]);
 const [busy,setBusy]=useState(false);
 const [recovery,setRecovery]=useState<DesktopMachine|null>(null);
 const [cleanupConfirmed,setCleanupConfirmed]=useState(false);
 const [recoveryReason,setRecoveryReason]=useState("");
 const [error,setError]=useState("");
 const [detail,setDetail]=useState<DesktopRun|null>(null);
 const {paged:pagedRuns,pager:runPager}=usePaging(runs,20);
 const [form,setForm]=useState({project_id:"",source_sha:"",artifact_sha256:"",platform:"windows-amd64",scenario:"desktop-observe",scenario_version:"1",checks:"desktop_observed"});
 const load=useCallback(async()=>{
  setBusy(true);
  try{
   const [m,r,p]=await Promise.all([api.listTestMachines(),api.listTestRuns(),api.listProjects()]);
   setMachines(m);setRuns(r);setProjects(p);setError("");
   setDetail(old=>old?r.find(item=>item.id===old.id)??null:null);
  }catch(e){setError(e instanceof Error?e.message:"读取失败");}
  finally{setBusy(false);}
 },[]);
 useEffect(()=>{void load();},[load]);
 async function create(){
  if(!form.project_id||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(form.source_sha)||! /^[a-f0-9]{64}$/.test(form.artifact_sha256)){
   notify("请选择项目，并填写完整源码 SHA 和安装包 SHA-256","error");return;
  }
  const required_checks=form.checks.split(/[\s,，]+/).filter(Boolean);
  if(!form.scenario.trim()||!form.scenario_version.trim()||!required_checks.length||new Set(required_checks).size!==required_checks.length){
   notify("请填写场景、版本和不重复的必需检查项","error");return;
  }
  setBusy(true);
  try{
   const {checks,...spec}=form;
   await api.createTestRun({...spec,scenario:form.scenario.trim(),scenario_version:form.scenario_version.trim(),required_checks});
   notify("测试任务已排队；等待支持该场景的 Runner 领取");await load();
  }catch(e){notify(e instanceof Error?e.message:"创建失败","error");}
  finally{setBusy(false);}
 }
 async function cancel(id:string){
  setBusy(true);
  try{await api.cancelTestRun(id);notify("已请求停止；机器需确认清理后释放");await load();}
  catch(e){notify(e instanceof Error?e.message:"取消失败","error");}
  finally{setBusy(false);}
 }
 async function setEnabled(machine:DesktopMachine){
  setBusy(true);
  try{await api.setTestMachineEnabled(machine.id,!machine.enabled);notify(machine.enabled?"机器已停用；执行中的任务会停止，仍需检查本地清理":"机器已启用");await load();}
  catch(e){notify(e instanceof Error?e.message:"操作失败","error");}
  finally{setBusy(false);}
 }
 async function recover(){
  if(!recovery||!cleanupConfirmed||recoveryReason.trim().length<3)return;
  setBusy(true);
  try{
   await api.recoverTestMachine(recovery.id,recovery.generation,recoveryReason.trim());
   setRecovery(null);setCleanupConfirmed(false);setRecoveryReason("");
   notify("占用已解除，机器仍停用；可按需重新启用");await load();
  }catch(e){notify(e instanceof Error?e.message:"恢复失败，请刷新机器状态","error");}
  finally{setBusy(false);}
 }
 async function download(runID:string,reference:string){
  if(!/^sha256:[a-f0-9]{64}$/.test(reference)){notify("此证据尚未上传","error");return;}
  try{
   const headers:Record<string,string>={};const token=getToken();if(token)headers.Authorization="Bearer "+token;
   const res=await fetch("/admin/test-runs/"+encodeURIComponent(runID)+"/evidence/"+reference.slice(7),{headers,credentials:"same-origin"});
   if(!res.ok)throw new Error("证据下载失败（"+res.status+"）");
   const url=URL.createObjectURL(await res.blob());const link=document.createElement("a");
   link.href=url;link.download=reference.slice(7);link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch(e){notify(e instanceof Error?e.message:"下载失败","error");}
 }
 return <div className="page-body testlab-page">
  <div className="notice">场景名称和版本必须与测试机已部署配置一致。桌面观察仅用于读取和截图，不满足发布验收门禁。</div>
  {error && <div role="alert" className="notice warn">{error}</div>}

  <div className="card">
   <div className="card-head">
    <div>
     <div className="card-title">新建桌面测试</div>
     <div className="card-sub">绑定源码、制品与测试场景，由支持该平台的测试机领取执行。</div>
    </div>
   </div>
   <div className="card-body">
    <div className="form-grid testlab-form">
     <div className="field">
      <label>项目</label>
      <select aria-label="项目" value={form.project_id} onChange={e=>setForm({...form,project_id:e.target.value})}>
       <option value="">请选择项目</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
     </div>
     <div className="field">
      <label>平台</label>
      <select aria-label="平台" value={form.platform} onChange={e=>setForm({...form,platform:e.target.value})}>
       {["windows-amd64","darwin-arm64","darwin-amd64","linux-amd64"].map(p=><option key={p}>{p}</option>)}
      </select>
     </div>
     <div className="field">
      <label>源码 SHA</label>
      <input aria-label="源码 SHA" value={form.source_sha} onChange={e=>setForm({...form,source_sha:e.target.value.trim()})}/>
     </div>
     <div className="field">
      <label>制品 SHA-256</label>
      <input aria-label="制品 SHA-256" value={form.artifact_sha256} onChange={e=>setForm({...form,artifact_sha256:e.target.value.trim()})}/>
     </div>
     <div className="field">
      <label>场景</label>
      <input aria-label="场景" value={form.scenario} onChange={e=>setForm({...form,scenario:e.target.value})}/>
     </div>
     <div className="field">
      <label>场景版本</label>
      <input aria-label="场景版本" value={form.scenario_version} onChange={e=>setForm({...form,scenario_version:e.target.value})}/>
     </div>
     <div className="field wide">
      <label>必需检查项</label>
      <input aria-label="必需检查项" placeholder="以逗号或空格分隔" value={form.checks} onChange={e=>setForm({...form,checks:e.target.value})}/>
      <div className="tiny">这些检查项必须全部通过并上传证据；填写名称不会自动安装测试场景。</div>
     </div>
    </div>
    <div className="btn-row testlab-form-actions">
     <button className="btn primary" disabled={busy} onClick={()=>void create()}>创建测试任务</button>
     <button className="btn" disabled={busy} onClick={()=>void load()}>刷新</button>
    </div>
   </div>
  </div>

  <div className="card">
   <div className="card-head">
    <div>
     <div className="card-title">测试机</div>
     <div className="card-sub">查看平台、连接心跳和占用状态；失效租约需人工确认清理后再释放。</div>
    </div>
   </div>
   <div className="card-body">
    {machines.length ? <div className="table-scroll">
     <table className="table testlab-table"><thead><tr><th>机器</th><th>平台</th><th>状态</th><th>最近心跳</th><th>操作</th></tr></thead><tbody>
      {machines.map(m=><tr key={m.id}><td className="mono">{m.id}</td><td>{m.platform}</td>
       <td>{!m.enabled?<span className="chip bad">已停用</span>:m.run_id?(m.lease_until&&Date.parse(m.lease_until)<Date.now()?<span className="chip warn">租约过期，待恢复</span>:<span className="chip">执行中</span>):<span className="chip ok">空闲（连接待确认）</span>}</td>
       <td>{m.last_seen?new Date(m.last_seen).toLocaleString():"尚未连接"}</td>
       <td><div className="row-actions"><button className="btn small" disabled={busy||(!m.enabled&&!!m.run_id)} onClick={()=>void setEnabled(m)}>{m.enabled?"停用机器":m.run_id?"等待清理确认":"启用机器"}</button>{!m.enabled&&!!m.run_id&&<button className="btn small" disabled={busy} onClick={()=>{setRecovery({...m});setCleanupConfirmed(false);setRecoveryReason("");}}>确认清理并解除占用</button>}</div></td></tr>)}
     </tbody></table>
    </div> : <div className="empty"><h3>尚未登记测试机</h3><div className="tiny">由管理员部署 Runner 后登记机器身份。</div></div>}
   </div>
  </div>

  {recovery&&<div className="card" role="region" aria-label="测试机恢复">
   <div className="card-head">
    <div><div className="card-title">解除 {recovery.id} 的占用</div><div className="card-sub">此操作只解除占用，不会执行本机清理。</div></div>
   </div>
   <div className="card-body">
    <p className="testlab-copy">任务：{recovery.run_id}。请先在测试机确认 Runner 和测试子进程已停止、测试资源已清理。</p>
    <div className="testlab-recovery-form">
     <label className="testlab-checkbox"><input type="checkbox" checked={cleanupConfirmed} onChange={e=>setCleanupConfirmed(e.target.checked)}/>我已确认本机清理完成</label>
     <div className="field"><label>清理说明</label><input aria-label="清理说明" value={recoveryReason} onChange={e=>setRecoveryReason(e.target.value)} maxLength={1000}/></div>
     <div className="btn-row testlab-form-actions">
      <button className="btn primary" disabled={busy||!cleanupConfirmed||recoveryReason.trim().length<3} onClick={()=>void recover()}>解除占用，保持停用</button>
      <button className="btn" disabled={busy} onClick={()=>setRecovery(null)}>取消</button>
     </div>
    </div>
   </div>
  </div>}

  <div className="card">
   <div className="card-head">
    <div><div className="card-title">最近 100 次运行</div><div className="card-sub">查看测试状态、必需检查项与可下载证据。</div></div>
   </div>
   <div className="card-body">
    <div className="table-scroll">
     <table className="table testlab-table"><thead><tr><th>运行</th><th>场景</th><th>平台</th><th>状态</th><th>操作</th></tr></thead><tbody>
      {pagedRuns.map(r=><tr key={r.id}><td className="mono">{r.id}</td><td>{r.spec.scenario}</td><td>{r.spec.platform}</td><td><span className="chip">{r.status}</span></td>
       <td><div className="row-actions"><button className="btn small" onClick={()=>setDetail(r)}>详情</button>{["QUEUED","RUNNING"].includes(r.status)&&<button className="btn small danger" disabled={busy} onClick={()=>void cancel(r.id)}>取消</button>}</div></td></tr>)}
     </tbody></table>
    </div>
    <Pager {...runPager} sizes={[20,50,100]} label="运行" />
    {!runs.length&&<div className="testlab-empty">暂无测试运行。</div>}
   </div>
  </div>

  {detail&&<div className="card">
   <div className="card-head">
    <div><div className="card-title">运行 {detail.id}</div><div className="card-sub">{detail.spec.scenario} / {detail.spec.scenario_version} · {detail.status}</div></div>
    <button className="btn small" onClick={()=>setDetail(null)}>关闭详情</button>
   </div>
   <div className="card-body">
    <div className="testlab-run-meta">
     <div><span>源码 SHA</span><code className="mono">{detail.spec.source_sha}</code></div>
     <div><span>制品 SHA-256</span><code className="mono">{detail.spec.artifact_sha256}</code></div>
     <div><span>创建时间</span><b>{new Date(detail.created_at).toLocaleString()}</b></div>
     <div><span>完成时间</span><b>{detail.finished_at?new Date(detail.finished_at).toLocaleString():"尚未完成"}</b></div>
    </div>
    <h4>必需检查项</h4>
    <div className="table-scroll">
     <table className="table testlab-table"><thead><tr><th>检查项</th><th>结果</th><th>证据</th></tr></thead><tbody>
      {detail.spec.required_checks.map(id=>{
       const check=detail.report?.checks.find(c=>c.id===id);
       const uploaded=!!check&&/^sha256:[a-f0-9]{64}$/.test(check.evidence);
       return <tr key={id}><td>{id}</td><td>{check?.status??"未返回"}</td><td>{uploaded?<button className="btn small" onClick={()=>void download(detail.id,check!.evidence)}>下载证据</button>:"无已上传证据"}</td></tr>;
      })}
     </tbody></table>
    </div>
    {detail.report?.checks.filter(c=>!detail.spec.required_checks.includes(c.id)).map(c=><p key={c.id}>附加检查 {c.id}：{c.status} {/^sha256:[a-f0-9]{64}$/.test(c.evidence)&&<button className="btn small" onClick={()=>void download(detail.id,c.evidence)}>下载证据</button>}</p>)}
    <div className="notice testlab-gate-note">{detail.spec.scenario==="desktop-observe"?"此结果仅用于桌面观察，不满足发布验收门禁。":(!detail.report?"尚未提交报告。":"测试报告已返回。")}</div>
   </div>
  </div>}
 </div>;
}
