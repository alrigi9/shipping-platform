'use strict';
(()=>{
 // Move the existing manager after accounting has attached to the shop panel.
 const manage=document.querySelector('[data-admin-panel=shop]'),orders=document.getElementById('shopOrderManager'),panel=document.createElement('section');
 panel.dataset.adminPanel='shop-orders';panel.className='hidden shop-admin';const title=document.createElement('h2');title.textContent='طلبات المتجر';orders.querySelector('h3')?.remove();panel.append(title,orders);document.querySelector('.admin-content').append(panel);
 function links(parent,entries){const row=document.createElement('div');row.className='action-row shop-admin-links';for(const [label,tab]of entries){const b=document.createElement('button');b.type='button';b.className='secondary';b.textContent=label;b.onclick=()=>{document.querySelector('.admin-nav [data-admin-tab="'+tab+'"]').click();scrollTo({top:0});};row.append(b);}parent.querySelector('h2').after(row);}
 links(manage,[['عرض طلبات المتجر','shop-orders']]);links(panel,[['المنتجات والمخزون والربحية','shop']]);
 const info=document.createElement('p');info.className='hint';info.textContent='طلبات شراء المنتجات فقط، مع تجهيزها ودفعها وبوالص توصيلها. طلبات إصدار البوالص المستقلة في قسم «طلبات البوالص».';orders.prepend(info);
 const shipping=document.querySelector('[data-admin-panel=shipments]'),hint=document.createElement('p');hint.className='hint';hint.textContent='طلبات إصدار البوالص عبر الموقع وتيلجرام. طلبات شراء منتجات المتجر في قسم «طلبات المتجر».';shipping.querySelector('.section-heading').after(hint);
 const tab=new URLSearchParams(location.hash.split('?')[1]).get('tab');if(tab==='shop-orders'&&!document.getElementById('adminPanel').classList.contains('hidden'))adminTab(tab);
})();
