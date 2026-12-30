import {query} from '../config/db.js';
export async function sendSubscriptionEmail(gymId,payment){
 if(!process.env.RESEND_API_KEY||!process.env.EMAIL_FROM)return {sent:false,reason:'not_configured'};
 const dup=await query(`SELECT 1 FROM subscription_events WHERE gym_id=$1 AND type='confirmation_email' AND detail->>'payment_id'=$2`,[gymId,payment.id]);
 if(dup.rowCount)return {sent:false,reason:'duplicate'};
 const {rows}=await query(`SELECT u.email,u.full_name,g.name gym_name FROM users u JOIN gyms g ON g.id=u.gym_id WHERE u.gym_id=$1 AND u.role='admin' LIMIT 1`,[gymId]);
 if(!rows.length)return {sent:false,reason:'no_owner'};
 const o=rows[0];
 const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json'},
 body:JSON.stringify({from:process.env.EMAIL_FROM,to:o.email,subject:'Your IronPulse subscription is confirmed!',
 html:`<h2>Thank you, ${o.full_name||''}!</h2><p>Your IronPulse ${payment.plan_code} subscription for ${o.gym_name} is confirmed.</p><p>Amount paid: Rs. ${payment.amount_paise/100}<br>Reference: ${payment.id}</p><p>Team IronPulse</p>`})});
 if(!r.ok)return {sent:false,reason:'provider_error'};
 await query(`INSERT INTO subscription_events(gym_id,type,detail) VALUES($1,'confirmation_email',jsonb_build_object('payment_id',$2::text))`,[gymId,payment.id]);
 return {sent:true};
}
