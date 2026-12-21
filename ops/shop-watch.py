#!/usr/bin/env python3
"""Read-only store monitor; runs independently of the website and bot services."""
import datetime,json,os,pathlib,shutil,sqlite3,time,urllib.request
DB=os.environ.get('SHOP_WATCH_DB','/home/hesham/shipping-platform/data/live.db')
STATE=pathlib.Path(os.environ.get('SHOP_WATCH_STATE','/var/lib/shipchat-store-watch/state.json'))
ORIGIN='https://shipchat.app'
def get(path):
    started=time.monotonic()
    try:
        req=urllib.request.Request(ORIGIN+path,headers={'User-Agent':'ShipChat-Store-Monitor/1.0'})
        with urllib.request.urlopen(req,timeout=10) as r:
            body=r.read(2*1024*1024)
            return {'ok':r.status==200,'ms':round((time.monotonic()-started)*1000),'json':json.loads(body) if path.startswith('/api/') else None,'html':body.decode(errors='replace') if not path.startswith('/api/') else ''}
    except Exception:return {'ok':False,'ms':round((time.monotonic()-started)*1000)}
def collect(now):
    metrics={'at':int(now),'issues':{},'visits':{},'requests':[],'orders':[],'inventory':[]}; issues=metrics['issues']
    for path,key in [('/api/health','health'),('/shope/','page'),('/api/shop/catalog','catalog')]:
        r=get(path)
        if not r['ok']:r=get(path) # confirm a transient failure before alerting
        if not r['ok']:issues[key]='تعذر الوصول إلى '+{'health':'خدمة المتجر','page':'صفحة المتجر','catalog':'كتالوج المنتجات'}[key]
        elif key=='health' and not r['json'].get('ready'):issues['ready']='إعدادات الدفع أو الشحن غير جاهزة حسب فحص الخدمة'
        elif key=='page' and 'id="products"' not in r['html']:issues['page']='صفحة المتجر لا تعرض قالب المنتجات المتوقع'
        elif key=='catalog':
            if not r['json'].get('enabled'):issues['closed']='المتجر لا يقبل الطلبات حاليًا'
            if not r['json'].get('products'):issues['products']='لا توجد منتجات معروضة في المتجر'
        if r['ok'] and r['ms']>5000:issues['slow-'+key]='استجابة '+key+' بطيئة: '+str(r['ms'])+' مللي ثانية'
    usage=shutil.disk_usage('/');metrics['diskPercent']=round(100*usage.used/usage.total,1)
    if metrics['diskPercent']>=92:issues['disk']='مساحة السيرفر المستخدمة '+str(metrics['diskPercent'])+'%'
    recipient=None
    try:
        conn=sqlite3.connect('file:'+DB+'?mode=ro',uri=True,timeout=5);conn.row_factory=sqlite3.Row
        with conn:
            row=conn.execute('SELECT config FROM shop_telegram_config WHERE id=1').fetchone(); cfg=json.loads(row[0]) if row else {};u=cfg.get('recipient') or {}
            if cfg.get('enabled') and cfg.get('operations') and str(u.get('chatId','')).isdigit() and str(u.get('chatId'))==str(u.get('userId')):recipient=str(u['chatId'])
            now_ms=int(now*1000);since=now_ms-3600000
            tables={r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if 'shop_visit_sessions' in tables:
                metrics['visits']=dict(conn.execute('SELECT count(*) sessions,coalesce(sum(last_seen>?),0) live,coalesce(sum(errors),0) errors FROM shop_visit_sessions WHERE last_seen>?',(now_ms-90000,since)).fetchone())
                metrics['funnel']=[dict(r) for r in conn.execute('SELECT stage,count(*) sessions FROM shop_visit_sessions WHERE last_seen>? GROUP BY stage',(since,))]
                recent=conn.execute('SELECT count(*) n FROM shop_visit_sessions WHERE last_seen>? AND errors>0',(now_ms-300000,)).fetchone()[0]
                if recent>=3:issues['browser']='رُصدت أخطاء واجهة أو اتصال في '+str(recent)+' جلسات خلال 5 دقائق'
            else:issues['telemetry']='متابعة مسار الزائر لم تُفعّل بعد'
            if 'shop_request_metrics' in tables:
                metrics['requests']=[dict(r) for r in conn.execute('SELECT category,status,sum(count) n,sum(slow) slow,round(sum(duration_total)*1.0/sum(count)) averageMs FROM shop_request_metrics WHERE minute>=? GROUP BY 1,2',(int(now/60)-5,))]
                for r in metrics['requests']:
                    if r['status']>=500:issues['api-'+r['category']]='أخطاء خادم في '+r['category']+': '+str(r['n'])+' خلال 5 دقائق'
                    elif r['status']==429 and r['n']>=3:issues['limit-'+r['category']]='تكرار منع الطلبات بحد الاستخدام في '+r['category']
                    if r['slow']>=5 and r['averageMs']>3000:issues['latency-'+r['category']]='بطء متكرر في '+r['category']
            metrics['orders']=[dict(r) for r in conn.execute("SELECT m.payment_state,s.inventory_state,count(*) n FROM shop_orders s LEFT JOIN checkout_meta m ON m.order_id=s.order_id WHERE julianday(s.created_at)>=julianday('now','-1 hour') GROUP BY 1,2")]
            metrics['inventory']=[dict(r) for r in conn.execute('SELECT id,stock FROM shop_products WHERE active=1')]
            if any(r['stock']<0 for r in metrics['inventory']):issues['stock-negative']='كمية مخزون سالبة؛ يلزم تدخل عاجل'
            if metrics['inventory'] and all(r['stock']<=0 for r in metrics['inventory']):issues['stock-empty']='لا توجد كمية متاحة للبيع؛ راجع المخزون والحجوزات قبل زيادة الإعلان'
            failed=conn.execute("SELECT count(*) FROM shop_orders s JOIN customer_orders o ON o.id=s.order_id JOIN checkout_meta m ON m.order_id=o.id WHERE m.payment_state='paid' AND o.state IN ('shipping_failed','shipping_unknown','order_creation_failed','order_creation_unknown')").fetchone()[0]
            if failed:issues['shipping']='طلبات متجر مدفوعة متعثرة في إصدار البوليصة: '+str(failed)
            uncertain=conn.execute("SELECT count(*) FROM shop_orders s JOIN checkout_meta m ON m.order_id=s.order_id WHERE s.inventory_state='reserved' AND s.release_after<? AND m.payment_state IN ('unknown','processing')",(now_ms-15*60000,)).fetchone()[0]
            if uncertain:issues['payment-unknown']='حالة دفع غير محسومة بعد مهلة الحجز بأكثر من 15 دقيقة: '+str(uncertain)
        conn.close()
    except Exception:issues['database']='تعذر قراءة مؤشرات المتجر؛ حالة الطلبات غير مؤكدة'
    metrics['deliveryReady']=bool(recipient)
    return metrics,recipient

def decide(previous,metrics,now):
    old=previous.get('incidents',{});current=metrics['issues'];new={};notices=[]
    for key,text in current.items():
        item=dict(old.get(key,{'first':int(now),'lastSent':0}));new[key]=item
        if not item['lastSent'] or now-item['lastSent']>=1800:notices.append((key,text))
    for key,item in old.items():
        if key not in current and item.get('lastSent'):notices.append(('recovery:'+key,'عاد المؤشر لطبيعته: '+key))
    return new,notices

def send(chat,text):
    try:
        credential=pathlib.Path(os.environ['CREDENTIALS_DIRECTORY'])/'bot-secrets'
        token=json.loads(credential.read_text())['TELEGRAM_BOT_TOKEN']
        req=urllib.request.Request('https://api.telegram.org/bot'+token+'/sendMessage',data=json.dumps({'chat_id':chat,'text':text,'reply_markup':{'inline_keyboard':[[{'text':'فتح طلبات المتجر','url':ORIGIN+'/#/admin?tab=shop-orders'}]]}}).encode(),headers={'Content-Type':'application/json'})
        with urllib.request.urlopen(req,timeout=15) as r:return bool(json.load(r).get('ok'))
    except Exception:return False

def main():
    now=time.time()
    try:previous=json.loads(STATE.read_text())
    except Exception:previous={}
    metrics,recipient=collect(now);incidents,notices=decide(previous,metrics,now)
    sent=False
    if recipient and notices:
        local=datetime.datetime.fromtimestamp(now,datetime.timezone(datetime.timedelta(hours=3))).strftime('%Y-%m-%d %H:%M')
        text='تنبيه متابعة متجر ShipChat\n'+local+' — بتوقيت السعودية\n'+'\n'.join('• '+text for _,text in notices[:12])
        text+='\nالجلسات المرصودة آخر ساعة: '+str(metrics['visits'].get('sessions','غير متاح'))+' · نشط الآن: '+str(metrics['visits'].get('live','غير متاح'))
        sent=send(recipient,text)
        if sent:
            for key,_ in notices[:12]:
                if key in incidents:incidents[key]['lastSent']=int(now)
    # Keep recovery pending when delivery fails; never mark an undelivered warning as sent.
    delivered={key for key,_ in notices[:12]} if sent else set()
    for key,_ in notices:
        if key.startswith('recovery:') and key not in delivered:incidents[key[9:]]=previous['incidents'][key[9:]]
    metrics['incidents']=incidents;metrics['lastDeliveryAt']=int(now) if sent else previous.get('lastDeliveryAt')
    STATE.parent.mkdir(parents=True,exist_ok=True);tmp=STATE.with_suffix('.tmp');tmp.write_text(json.dumps(metrics,ensure_ascii=False));tmp.chmod(0o600);tmp.replace(STATE)
    print(json.dumps({'ok':True,'issues':list(metrics['issues']),'deliveryReady':bool(recipient),'sent':sent,'visits':metrics['visits']},ensure_ascii=False))
if __name__=='__main__':main()
