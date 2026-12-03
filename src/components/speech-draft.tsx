'use client';
import { useEffect,useRef,useState } from 'react';
import { Mic,Square } from 'lucide-react';
import { Notice } from './ui';

/** Dictation is optional and never publishes or submits the resulting text. */
export function SpeechDraft({onConfirm}:{onConfirm:(text:string)=>void}){
 const [supported,setSupported]=useState(false),[online,setOnline]=useState(false),[listening,setListening]=useState(false),[text,setText]=useState(''),[error,setError]=useState('');
 const active=useRef<any>(null),timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
 useEffect(()=>{setSupported(!!((window as any).SpeechRecognition||(window as any).webkitSpeechRecognition));return()=>{active.current?.abort();if(timer.current)clearTimeout(timer.current)}},[]);
 async function start(){setError('');try{
  const Speech=(window as any).SpeechRecognition||(window as any).webkitSpeechRecognition;if(!Speech)throw new Error('当前浏览器不支持语音转写，请使用文字填写或联系运营协助录入。');
  const recognition=new Speech();recognition.lang='zh-CN';recognition.continuous=true;recognition.interimResults=false;
  if(!online){if(!('processLocally' in recognition)||!Speech.available)throw new Error('当前浏览器没有可用的本机语音识别。可选择允许浏览器语音服务，或继续手填。');const state=await Speech.available({langs:['zh-CN'],processLocally:true});if(state!=='available')throw new Error('本机中文语音包尚未就绪，请在浏览器中安装，或选择浏览器语音服务。');recognition.processLocally=true;}
  recognition.onresult=(event:any)=>{let result='';for(let i=event.resultIndex;i<event.results.length;i++){if(event.results[i].isFinal)result+=event.results[i][0].transcript;}setText(previous=>(previous+result).slice(0,4000))};
  recognition.onerror=(event:any)=>{const messages:Record<string,string>={'not-allowed':'麦克风权限未开启，请在浏览器中允许后重试。','no-speech':'没有听到清晰语音，可重试或手动补充。','network':'语音服务连接失败，已转写的文字仍保留。','language-not-supported':'当前语音服务不支持中文，请手动填写。'};setError(messages[event.error]||'语音识别暂未完成，可重新录入或手动填写。');setListening(false)};
  recognition.onend=()=>{setListening(false);active.current=null;if(timer.current)clearTimeout(timer.current)};
  active.current=recognition;recognition.start();setListening(true);timer.current=setTimeout(()=>recognition.stop(),60000);
 }catch(e){setError((e as Error).message);setListening(false)}}
 return <details className="sf-stack"><summary>用语音描述资源</summary><p className="sf-muted">每次最多 60 秒。转写后请核对，确认的文字只加入草稿。不要口述证件、银行账户或健康资料。</p>{supported?<><label className="sf-actions"><input type="checkbox" className="check" checked={online} disabled={listening} onChange={e=>setOnline(e.target.checked)}/><span>允许浏览器语音服务处理音频（可能发送至浏览器服务商）</span></label><div className="sf-actions">{listening?<button type="button" className="btn" onClick={()=>active.current?.stop()}><Square size={16}/>结束转写</button>:<button type="button" className="btn" onClick={start}><Mic size={16}/>开始语音描述</button>}<span role="status">{listening?'正在听，请描述服务内容与特色…':'默认优先本机识别'}</span></div></>:<Notice>当前浏览器不支持语音转写，可使用文字输入或请运营协助录入。</Notice>}{error&&<Notice tone="warn">{error}</Notice>}{text&&<><label className="field"><span className="label">待确认的转写文字</span><textarea className="textarea" maxLength={4000} rows={4} value={text} onChange={e=>setText(e.target.value)}/></label><button type="button" className="btn" disabled={listening||!text.trim()} onClick={()=>{onConfirm(text.trim());setText('')}}>核对无误，加入资源草稿</button></>}</details>
}
