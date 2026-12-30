import {Router} from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import {z} from 'zod';
import {pool,query} from '../config/db.js';
import {env} from '../config/env.js';
import {authenticate,authorize} from '../middleware/auth.js';
import {encrypt,decrypt,hash,safeEqual} from '../lib/security.js';
import {queuePaymentConfirmation,whatsappConfig} from '../lib/whatsapp.js';
import {buildReceiptPdf,buildTablePdf} from '../lib/receiptPdf.js';
import {requireSubscription,PLANS,logEvent} from '../lib/subscription.js';

const r=Router();
const auth=authenticate;
const admin=authorize('admin');
const staff=authorize('admin','staff');
const gym=req=>req.user.gym_id;

const modules=[
  'members','memberships','attendance','payments','finance',
  'trials','trainers','classes','equipment','whatsapp','online_payments'
];

function token(user){
  return jwt.sign({
    id:user.id,
    email:user.email,
    role:user.role,
    full_name:user.full_name,
    gym_id:user.gym_id,
    gym_name:user.gym_name,
    gym_slug:user.gym_slug
  },env.jwtSecret,{expiresIn:env.jwtExpiresIn});
}


function phoneValue(v){
  const d=String(v||'').replace(/\D/g,'');
  if(d.length===10)return '91'+d;
  if(d.length===11&&d.startsWith('0'))return '91'+d.slice(1);
  return d;
}



function invoiceNumber(){
  return 'INV-'+Date.now()+'-'+crypto.randomBytes(2).toString('hex').toUpperCase();
}

function memberCode(prefix='M'){
  return prefix+'-'+Date.now().toString(36).toUpperCase()+'-'+crypto.randomBytes(3).toString('hex').toUpperCase();
}


function slugify(s){
  return s.toLowerCase().normalize('NFKD')
    .replace(/[^a-z0-9]+/g,'-')
    .replace(/^-|-$/g,'').slice(0,70)||'gym';
}

function moduleGate(key){
  return async(req,res,next)=>{
    try{
      const q=await query(
        'SELECT enabled FROM gym_modules WHERE gym_id=$1 AND module_key=$2',
        [gym(req),key]
      );
      if(!q.rowCount||!q.rows[0].enabled)
        return res.status(403).json({
          message:`${key} feature is disabled in this gym's settings`
        });
      next();
    }catch(e){next(e);}
  };
}

async function integration(g,provider){
  const q=await query(
    'SELECT config_encrypted,enabled FROM gym_integrations WHERE gym_id=$1 AND provider=$2',
    [g,provider]
  );
  return q.rowCount&&q.rows[0].enabled
    ?decrypt(q.rows[0].config_encrypted):null;
}

// Renewal payment links (reminder job) carry this marker in the payment
// description so the webhook knows to extend the membership, not just
// settle the expiring subscription. Legacy reminder descriptions
// ("<plan> renewal payment link") are also recognised.
const RENEWAL_MARKER='[ironpulse:renewal]';
function isRenewalPayment(payment){
  const d=String(payment?.description||'');
  return d.includes(RENEWAL_MARKER)||/renewal payment link/i.test(d);
}

// Duplicate-collection guard: a pending invoice backed by a live Razorpay
// payment link must not also be settled manually, or the member could pay
// the link afterwards and be charged twice. We try to cancel the link via
// Razorpay first; if that is not possible we reject with 409 and tell the
// owner what to do. Runs inside the caller's transaction (invoice locked).
async function cancelLivePaymentLinks(c,g,paymentId){
  const orders=await c.query(`
    SELECT id,provider_order_id
    FROM payment_orders
    WHERE gym_id=$1 AND payment_id=$2
      AND status IN ('created','pending')
    FOR UPDATE
  `,[g,paymentId]);

  if(!orders.rowCount)return;

  const cfg=await integration(g,'razorpay');
  const conflict=msg=>Object.assign(new Error(msg),{status:409});

  for(const order of orders.rows){
    const linkId=String(order.provider_order_id||'');
    if(!linkId.startsWith('plink_')||!cfg)
      throw conflict(
        'This invoice has a live online payment link. Cancel or expire the link in Razorpay, or let the member pay online, before recording a manual payment against it.'
      );

    let resp,data;
    try{
      resp=await fetch(
        `https://api.razorpay.com/v1/payment_links/${encodeURIComponent(linkId)}/cancel`,
        {
          method:'POST',
          headers:{
            Authorization:`Basic ${Buffer.from(
              `${cfg.keyId}:${cfg.keySecret}`
            ).toString('base64')}`,
            'Content-Type':'application/json'
          },
          body:'{}'
        }
      );
      data=await resp.json().catch(()=>({}));
    }catch(e){
      throw conflict(
        'Could not reach Razorpay to cancel the live payment link for this invoice. Try again, or cancel the link in Razorpay before recording a manual payment.'
      );
    }

    // 'paid' means the member already paid online: never settle manually.
    if(data.status==='paid')
      throw conflict(
        'The member has already paid this invoice online. Do not record a manual payment against it.'
      );

    if(!resp.ok&&data.status!=='cancelled'&&data.status!=='expired')
      throw conflict(
        'Razorpay did not cancel the live payment link for this invoice ('+
        (data.error?.description||'provider error')+
        '). Cancel or expire the link in Razorpay, or let the member pay online, before recording a manual payment.'
      );

    await c.query(
      "UPDATE payment_orders SET status='cancelled' WHERE id=$1 AND gym_id=$2",
      [order.id,g]
    );
  }
}

// Same guard for recording cash against a subscription that has a live
// online link for its outstanding balance.
async function guardSubscriptionLiveLinks(c,g,subscriptionId){
  const q=await c.query(`
    SELECT p.id
    FROM payments p
    JOIN payment_orders po
      ON po.payment_id=p.id AND po.gym_id=p.gym_id
    WHERE p.gym_id=$1 AND p.subscription_id=$2
      AND p.status='pending'
      AND po.status IN ('created','pending')
  `,[g,subscriptionId]);
  for(const row of q.rows)
    await cancelLivePaymentLinks(c,g,row.id);
}

async function sendWhatsApp(g,phone,template,params=[]){
  const cfg=await integration(g,'whatsapp');
  if(!cfg)throw new Error('WhatsApp is not configured for this gym');

  const digits=phoneValue(phone);
  const body={
    messaging_product:'whatsapp',
    to:digits,
    type:'template',
    template:{
      name:template,
      language:{code:cfg.language||'en'},
      components:params.length?[{
        type:'body',
        parameters:params.map(text=>({type:'text',text:String(text)}))
      }]:[]
    }
  };

  const response=await fetch(
    `https://graph.facebook.com/${cfg.apiVersion||'v22.0'}/${cfg.phoneNumberId}/messages`,
    {
      method:'POST',
      headers:{
        Authorization:`Bearer ${cfg.accessToken}`,
        'Content-Type':'application/json'
      },
      body:JSON.stringify(body)
    }
  );

  const data=await response.json();
  if(!response.ok)throw new Error(data.error?.message||'WhatsApp provider error');
  return data.messages?.[0]?.id||null;
}

async function logNotification(g,phone,kind,id,status,error=null,providerId=null){
  await query(`
    INSERT INTO notification_logs(
      gym_id,recipient,kind,reference_id,status,error,provider_message_id
    )
    VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(gym_id,kind,reference_id)
    DO UPDATE SET
      status=EXCLUDED.status,
      error=EXCLUDED.error,
      provider_message_id=EXCLUDED.provider_message_id,
      sent_at=NOW()
  `,[g,phone,kind,id,status,error,providerId]);
}

// Reconcile a confirmed Razorpay payment.
// - Trial payments convert a trial visitor into a member.
// - Renewal payments (reminder-job links) create the next subscription so
//   the member's expiry actually extends.
// - Other payments settle the linked transaction.
// Idempotent: a duplicate webhook finds the order already paid (or the
// payment already allocated to the renewal subscription) and does nothing.
// Amount is verified against the expected invoice amount before settling.
async function reconcilePayment(g,{providerOrderId=null,paymentId=null,paidAmountPaise=null}={}){
  const c=await pool.connect();

  try{
    await c.query('BEGIN');

    const q=await c.query(`
      SELECT
        po.id order_row_id,
        po.payment_id,
        po.status order_status,
        po.amount_paise,
        po.provider_order_id,
        p.trial_visitor_id,
        p.subscription_id,
        p.user_id,
        p.total_amount,
        p.status payment_status,
        p.entry_type,
        p.description
      FROM payment_orders po
      JOIN payments p
        ON p.id=po.payment_id AND p.gym_id=po.gym_id
      WHERE po.gym_id=$1
        AND (
          ($2::text IS NOT NULL AND po.provider_order_id=$2)
          OR ($3::uuid IS NOT NULL AND po.payment_id=$3)
        )
      FOR UPDATE
    `,[g,providerOrderId,paymentId]);

    if(!q.rowCount){
      await c.query('COMMIT');
      return {ignored:'unknown_order'};
    }

    const row=q.rows[0];

    if(row.order_status==='paid'||row.payment_status==='paid'){
      await c.query(
        "UPDATE payment_orders SET status='paid' WHERE id=$1",
        [row.order_row_id]
      );
      await c.query('COMMIT');
      return {ignored:'already_paid'};
    }

    // Never settle an invoice for a different amount than expected.
    if(paidAmountPaise!==null&&paidAmountPaise!==undefined){
      const expectedPaise=Number(row.amount_paise)||
        Math.round(Number(row.total_amount)*100);
      if(Number(paidAmountPaise)!==expectedPaise){
        console.error(
          'Razorpay webhook amount mismatch for gym',g,
          'payment',row.payment_id,
          'expected paise',expectedPaise,
          'received paise',paidAmountPaise,
          '- not settling invoice'
        );
        await c.query('COMMIT');
        return {ignored:'amount_mismatch'};
      }
    }

    await c.query(`
      UPDATE payments
      SET status='paid',paid_at=NOW(),entry_type='payment'
      WHERE id=$1 AND gym_id=$2
    `,[row.payment_id,g]);

    await c.query(`
      UPDATE payment_orders
      SET status='paid'
      WHERE id=$1
    `,[row.order_row_id]);

    if(row.trial_visitor_id){
      const t=await c.query(`
        SELECT *
        FROM trial_visitors
        WHERE id=$1 AND gym_id=$2
        FOR UPDATE
      `,[row.trial_visitor_id,g]);

      if(t.rowCount&&t.rows[0].status!=='converted'&&t.rows[0].interested_plan_id){
        const trial=t.rows[0];

        let member=await c.query(`
          SELECT id
          FROM users
          WHERE gym_id=$1 AND phone=$2 AND role='member'
        `,[g,trial.phone]);

        if(!member.rowCount){
          member=await c.query(`
            INSERT INTO users(
              gym_id,member_code,full_name,email,password_hash,
              phone,role,status,whatsapp_opt_in,whatsapp_opt_in_at
            )
            VALUES(
              $1,$2,$3,$4,$5,$6,'member','active',$7,
              CASE WHEN $7 THEN NOW() ELSE NULL END
            )
            RETURNING id
          `,[
            g,memberCode('M'),trial.full_name,trial.email,
            await bcrypt.hash(crypto.randomBytes(24).toString('hex'),10),
            trial.phone,trial.whatsapp_opt_in
          ]);
        }

        const memberId=member.rows[0].id;

        if(trial.whatsapp_opt_in){
          await c.query(`
            UPDATE users
            SET whatsapp_opt_in=true,
                whatsapp_opt_in_at=COALESCE(whatsapp_opt_in_at,NOW())
            WHERE id=$1 AND gym_id=$2
          `,[memberId,g]);
        }

        const plan=await c.query(`
          SELECT duration_days,price
          FROM membership_plans
          WHERE id=$1 AND gym_id=$2
        `,[trial.interested_plan_id,g]);

        if(plan.rowCount){
          await c.query(`
            UPDATE member_subscriptions
            SET status='expired'
            WHERE gym_id=$1 AND user_id=$2 AND status='active'
          `,[g,memberId]);

          await c.query(`
            UPDATE users SET status='active'
            WHERE id=$1 AND gym_id=$2
          `,[memberId,g]);

          const sub=(await c.query(`
            INSERT INTO member_subscriptions(
              gym_id,user_id,plan_id,start_date,end_date,status,total_amount
            )
            VALUES(
              $1,$2,$3,CURRENT_DATE,
              CURRENT_DATE+($4-1),'active',$5
            )
            RETURNING id
          `,[
            g,memberId,trial.interested_plan_id,
            plan.rows[0].duration_days,plan.rows[0].price
          ])).rows[0];

          await c.query(`
            UPDATE payments
            SET user_id=$1,subscription_id=$2
            WHERE id=$3 AND gym_id=$4
          `,[memberId,sub.id,row.payment_id,g]);

          await c.query(`
            UPDATE trial_visitors
            SET status='converted',converted_member_id=$1
            WHERE id=$2 AND gym_id=$3
          `,[memberId,trial.id,g]);
        }
      }
    }else if(isRenewalPayment(row)&&row.user_id&&row.subscription_id){
      // Renewal link paid: extend the membership with a new subscription
      // for the same plan, starting the day after the old one ends (or
      // today if it already expired), and allocate this payment to it so
      // balances/revenue are correct. The old subscription keeps its own
      // price and receipts; any old debt stays visible separately.
      const old=await c.query(`
        SELECT ms.id,ms.plan_id,ms.end_date,mp.duration_days,mp.price
        FROM member_subscriptions ms
        JOIN membership_plans mp
          ON mp.id=ms.plan_id AND mp.gym_id=ms.gym_id
        WHERE ms.id=$1 AND ms.gym_id=$2 AND ms.user_id=$3
        FOR UPDATE
      `,[row.subscription_id,g,row.user_id]);

      if(old.rowCount){
        const o=old.rows[0];

        // Idempotency: if a subscription for this member/plan already
        // starts on the computed renewal start date, reuse it instead of
        // creating a second one (duplicate webhook / retry).
        const existing=await c.query(`
          SELECT id
          FROM member_subscriptions
          WHERE gym_id=$1 AND user_id=$2 AND plan_id=$3 AND id<>$4
            AND start_date=GREATEST($5::date+1,CURRENT_DATE)
          ORDER BY created_at DESC
          LIMIT 1
          FOR UPDATE
        `,[g,row.user_id,o.plan_id,o.id,o.end_date]);

        let newSubId;
        if(existing.rowCount){
          newSubId=existing.rows[0].id;
        }else{
          await c.query(`
            UPDATE member_subscriptions
            SET status='expired'
            WHERE gym_id=$1 AND user_id=$2 AND status='active' AND id<>$3
          `,[g,row.user_id,o.id]);

          const sub=(await c.query(`
            INSERT INTO member_subscriptions(
              gym_id,user_id,plan_id,start_date,end_date,status,total_amount
            )
            VALUES(
              $1,$2,$3,
              GREATEST($4::date+1,CURRENT_DATE),
              GREATEST($4::date+1,CURRENT_DATE)+($5-1),
              'active',$6
            )
            RETURNING id
          `,[g,row.user_id,o.plan_id,o.end_date,o.duration_days,o.price])).rows[0];
          newSubId=sub.id;

          // The expiring subscription is superseded by the renewal.
          await c.query(`
            UPDATE member_subscriptions
            SET status='expired'
            WHERE id=$1 AND gym_id=$2
          `,[o.id,g]);
        }

        await c.query(`
          UPDATE payments
          SET subscription_id=$1,entry_type='payment'
          WHERE id=$2 AND gym_id=$3
        `,[newSubId,row.payment_id,g]);

        await c.query(`
          UPDATE users SET status='active'
          WHERE id=$1 AND gym_id=$2
        `,[row.user_id,g]);
      }
    }

    await c.query('COMMIT');
    return {settled:true};
  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    throw e;
  }finally{
    c.release();
  }
}

// Enforce owner-selected modules at the API boundary.
r.use('/members',auth,requireSubscription,moduleGate('members'));
r.use('/plans',auth,requireSubscription,moduleGate('memberships'));
r.use('/attendance',auth,requireSubscription,moduleGate('attendance'));
r.use('/finance',auth,requireSubscription,moduleGate('finance'));
r.use('/trials',auth,requireSubscription,moduleGate('trials'));
r.use('/trainers',auth,requireSubscription,moduleGate('trainers'));
r.use('/classes',auth,requireSubscription,moduleGate('classes'));
r.use('/equipment',auth,requireSubscription,moduleGate('equipment'));

// Owner registration and login.
r.post('/register',async(req,res,next)=>{
  const c=await pool.connect();
  try{
    const d=z.object({
      gym_name:z.string().min(2).max(160),
      full_name:z.string().min(2),
      email:z.string().email(),
      plan_code:z.enum(['trial','monthly','annual']).optional().default('trial'),
      phone:z.string().min(7).refine(
        v=>phoneValue(v).length>=10,'Enter a valid phone number'
      ),
      password:z.string().min(10)
    }).parse(req.body);

    const email=d.email.toLowerCase().trim();
    await c.query('BEGIN');

    const exists=await c.query(
      "SELECT id FROM users WHERE lower(email)=lower($1) AND role='admin'",
      [email]
    );

    if(exists.rowCount){
      // Automatic recovery: pending deletion + same password restores account.
      const rec=await c.query(
        `SELECT u.id,u.gym_id,u.full_name,u.email,u.role,u.password_hash,g.name AS gym_name,g.slug AS gym_slug,g.deletion_scheduled_at
         FROM users u JOIN gyms g ON g.id=u.gym_id
         WHERE lower(u.email)=lower($1) AND u.role='admin' FOR UPDATE OF g`,[email]);
      const u=rec.rows[0];
      if(u?.deletion_scheduled_at && new Date(u.deletion_scheduled_at)>new Date()){
        if(!(await bcrypt.compare(d.password,u.password_hash)))
          throw Object.assign(new Error('This email has an account scheduled for deletion. Sign up with the original password to restore it.'),{status:409});
        await c.query('UPDATE gyms SET deletion_requested_at=NULL,deletion_scheduled_at=NULL WHERE id=$1',[u.gym_id]);
        await c.query('COMMIT');
        const {password_hash,...safe}=u; return res.json({token:token(u),user:safe,gym:{id:u.gym_id,name:u.gym_name},restored:true});
      }
      throw Object.assign(
        new Error('An owner account with this email already exists'),
        {status:409}
      );
    }

    let slug=slugify(d.gym_name);
    const taken=await c.query('SELECT 1 FROM gyms WHERE slug=$1',[slug]);
    if(taken.rowCount)slug+=`-${crypto.randomBytes(3).toString('hex')}`;

    const g=(await c.query(
      'INSERT INTO gyms(name,slug,owner_email,phone) VALUES($1,$2,$3,$4) RETURNING *',
      [d.gym_name,slug,email,phoneValue(d.phone)]
    )).rows[0];

    const u=(await c.query(`
      INSERT INTO users(
        gym_id,member_code,full_name,email,password_hash,phone,role,status
      )
      VALUES($1,'OWNER-001',$2,$3,$4,$5,'admin','active')
      RETURNING id,full_name,email,phone,role,gym_id
    `,[
      g.id,d.full_name,email,
      await bcrypt.hash(d.password,12),phoneValue(d.phone)
    ])).rows[0];

    await c.query(
      'INSERT INTO gym_settings(gym_id,settings) VALUES($1,$2)',
      [g.id,JSON.stringify({
        reminder_days_before:1,
        trial_duration_days:3,
        timezone:'Asia/Kolkata',
        currency:'INR'
      })]
    );

    for(const m of modules){
      await c.query(
        'INSERT INTO gym_modules(gym_id,module_key,enabled) VALUES($1,$2,$3)',
        [g.id,m,['members','memberships','attendance','payments','finance','trials','trainers'].includes(m)]
      );
    }

    // SaaS subscription for the new gym (separate from member payments).
    if(d.plan_code==='trial'){
      const dupTrial=await c.query(
        `SELECT 1 FROM users u JOIN gym_subscriptions s ON s.gym_id=u.gym_id
         WHERE u.role='admin' AND u.phone=$1 AND s.trial_start IS NOT NULL AND u.gym_id<>$2`,
        [phoneValue(d.phone),g.id]);
      if(dupTrial.rowCount)
        throw Object.assign(new Error('A free trial was already used with this phone number. Please choose a paid plan.'),{status:409});
      // Trial activates only after AutoPay mandate authorization (verify endpoint).
      await c.query(
        `INSERT INTO gym_subscriptions(gym_id,plan_code,status)
         VALUES($1,'trial','pending_payment')`,[g.id]);
    }else{
      await c.query(
        `INSERT INTO gym_subscriptions(gym_id,plan_code,status) VALUES($1,$2,'pending_payment')`,
        [g.id,d.plan_code]);
    }
    await logEvent(c,g.id,'registered',email,{plan_code:d.plan_code});

    await c.query('COMMIT');
    u.gym_name=g.name;
    u.gym_slug=g.slug;
    res.status(201).json({token:token(u),user:u,gym:g,plan_code:d.plan_code});
  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    next(e);
  }finally{c.release();}
});

r.post('/login',async(req,res,next)=>{
  try{
    const d=z.object({
      email:z.string().email(),
      password:z.string().min(1)
    }).parse(req.body);

    const q=await query(`
      SELECT
        u.id,u.full_name,u.email,u.phone,u.role,u.gym_id,
        g.name gym_name,g.slug gym_slug,u.password_hash
      FROM users u
      JOIN gyms g ON g.id=u.gym_id
      WHERE lower(u.email)=lower($1)
        AND u.role IN ('admin','staff')
        AND u.status='active'
        AND g.status='active'
    `,[d.email]);

    if(!q.rowCount||!(await bcrypt.compare(d.password,q.rows[0].password_hash)))
      return res.status(401).json({message:'Invalid email or password'});

    const u=q.rows[0];
    delete u.password_hash;
    res.json({token:token(u),user:u});
  }catch(e){next(e);}
});

r.get('/me',auth,async(req,res,next)=>{
  try{
    const q=await query(`
      SELECT
        u.id,u.full_name,u.email,u.phone,u.role,u.gym_id,
        g.name gym_name,g.slug gym_slug
      FROM users u
      JOIN gyms g ON g.id=u.gym_id
            WHERE u.id=$1 AND u.gym_id=$2
    `,[req.user.id,gym(req)]);

    if(!q.rowCount)
      return res.status(404).json({message:'Account not found'});

    const [mods,settings]=await Promise.all([
      query('SELECT module_key,enabled FROM gym_modules WHERE gym_id=$1',[gym(req)]),
      query('SELECT settings FROM gym_settings WHERE gym_id=$1',[gym(req)])
    ]);

    res.json({
      user:q.rows[0],
      modules:mods.rows,
      settings:settings.rows[0]?.settings||{}
    });
  }catch(e){next(e);}
});

// Dashboard.
r.get('/dashboard/stats',auth,requireSubscription,staff,async(req,res,next)=>{
  try{
    const g=gym(req);

    const [
      members,revenue,outstanding,attendance,expenses,
      expiring,checkins,modulesResult,recentPayments
    ]=await Promise.all([

      query(`
        SELECT
          COUNT(*) FILTER(
            WHERE u.status='active'
              AND EXISTS(
                SELECT 1 FROM member_subscriptions ms
                WHERE ms.gym_id=u.gym_id
                  AND ms.user_id=u.id
                  AND ms.status='active'
                  AND ms.end_date>=CURRENT_DATE
              )
          )::int active_members,
          COUNT(*) FILTER(WHERE u.status='frozen')::int frozen_members,
          COUNT(*) FILTER(WHERE u.status='inactive')::int inactive_members,
          COUNT(*)::int total_members
        FROM users u
        WHERE u.gym_id=$1 AND u.role='member'
      `,[g]),

      query(`
        SELECT
          COALESCE(SUM(total_amount) FILTER(
            WHERE status='paid'
              AND date_trunc('month',paid_at)=date_trunc('month',CURRENT_DATE)
          ),0)::numeric(12,2) month_revenue,
          COALESCE(SUM(total_amount) FILTER(
            WHERE status='paid'
          ),0)::numeric(12,2) total_revenue,
          COUNT(*) FILTER(WHERE status='pending')::int pending_count
        FROM payments
        WHERE gym_id=$1 AND entry_type='payment'
      `,[g]),

      // Outstanding balances are derived per subscription (original price
      // minus paid receipts) across ALL of a member's subscriptions, so
      // debt left on an old membership stays visible after renewal.
      // Pending invoice rows alone do not represent dues: a partial
      // payment creates no pending row for the remaining balance.
      query(`
        SELECT
          COALESCE(SUM(balance.pending_amount),0)::numeric(12,2)
            pending_amount,
          COUNT(DISTINCT balance.user_id) FILTER(
            WHERE balance.pending_amount>0
          )::int pending_balance_count
        FROM (
          SELECT
            ms.user_id,
            GREATEST(
              COALESCE(ms.total_amount,0)-COALESCE(paid.total_paid,0),0
            ) pending_amount
          FROM member_subscriptions ms
          LEFT JOIN LATERAL (
            SELECT COALESCE(SUM(total_amount),0) total_paid
            FROM payments
            WHERE gym_id=ms.gym_id
              AND user_id=ms.user_id
              AND subscription_id=ms.id
              AND entry_type='payment'
              AND status='paid'
          ) paid ON TRUE
          WHERE ms.gym_id=$1
        ) balance
      `,[g]),

      query(`
        SELECT
          COUNT(*) FILTER(
            WHERE attendance_date=CURRENT_DATE
          )::int today_attendance,
          COUNT(*) FILTER(
            WHERE attendance_date=CURRENT_DATE
              AND check_out_time IS NULL
          )::int currently_in_gym
        FROM attendance_logs
        WHERE gym_id=$1
      `,[g]),

      query(`
        SELECT
          COALESCE(SUM(amount) FILTER(
            WHERE date_trunc('month',expense_date)=date_trunc('month',CURRENT_DATE)
          ),0)::numeric(12,2) month_expenses,
          COALESCE(SUM(amount),0)::numeric(12,2) total_expenses
        FROM expenses
        WHERE gym_id=$1
      `,[g]),

      query(`
        SELECT
          ms.id,u.id member_id,u.full_name,u.member_code,u.phone,
          mp.name plan_name,ms.end_date,
          (ms.end_date-CURRENT_DATE)::int days_remaining
        FROM member_subscriptions ms
        JOIN users u ON u.id=ms.user_id AND u.gym_id=ms.gym_id
        JOIN membership_plans mp ON mp.id=ms.plan_id AND mp.gym_id=ms.gym_id
        WHERE ms.gym_id=$1
          AND ms.status='active'
          AND ms.end_date BETWEEN CURRENT_DATE AND CURRENT_DATE+7
        ORDER BY ms.end_date
      `,[g]),

      query(`
        SELECT
          a.id,a.check_in_time,a.check_out_time,a.check_in_method,
          u.full_name,u.member_code
        FROM attendance_logs a
        JOIN users u ON u.id=a.user_id AND u.gym_id=a.gym_id
        WHERE a.gym_id=$1
        ORDER BY a.check_in_time DESC
        LIMIT 8
      `,[g]),

      query('SELECT module_key,enabled FROM gym_modules WHERE gym_id=$1',[g]),

      query(`
        SELECT
          p.*,
          COALESCE(u.full_name,tv.full_name) full_name,
          COALESCE(u.member_code,'TRIAL') member_code
        FROM payments p
        LEFT JOIN users u ON u.id=p.user_id AND u.gym_id=p.gym_id
        LEFT JOIN trial_visitors tv ON tv.id=p.trial_visitor_id AND tv.gym_id=p.gym_id
        WHERE p.gym_id=$1 AND p.entry_type='payment'
        ORDER BY p.created_at DESC
        LIMIT 8
      `,[g])
    ]);

    res.json({
      stats:{
        ...members.rows[0],
        ...revenue.rows[0],
        ...outstanding.rows[0],
        ...attendance.rows[0],
        ...expenses.rows[0],
        net_month:
          Number(revenue.rows[0].month_revenue)-
          Number(expenses.rows[0].month_expenses)
      },
      expiring:expiring.rows,
      recentCheckins:checkins.rows,
      recentPayments:recentPayments.rows,
      modules:modulesResult.rows
    });
  }catch(e){next(e);}
});

r.get('/modules',auth,async(req,res,next)=>{
  try{
    res.json({
      modules:(await query(
        'SELECT module_key,enabled FROM gym_modules WHERE gym_id=$1 ORDER BY module_key',
        [gym(req)]
      )).rows
    });
  }catch(e){next(e);}
});

r.patch('/modules/:key',auth,requireSubscription,admin,async(req,res,next)=>{
  try{
    const key=req.params.key;
    if(!modules.includes(key))
      return res.status(404).json({message:'Unknown module'});

    const enabled=z.boolean().parse(req.body.enabled);

    if(!enabled&&['members','memberships','attendance'].includes(key))
      return res.status(400).json({message:'Core gym modules cannot be disabled'});

    if(enabled&&key==='online_payments'){
      const p=await query(
        "SELECT enabled FROM gym_modules WHERE gym_id=$1 AND module_key='payments'",
        [gym(req)]
      );
      if(!p.rows[0]?.enabled)
        return res.status(409).json({message:'Enable payment records before online payments'});
    }

    if(enabled&&['whatsapp','online_payments'].includes(key)){
      const cfg=await integration(gym(req),key==='whatsapp'?'whatsapp':'razorpay');
      if(!cfg)
        return res.status(409).json({message:'Configure this integration before enabling it'});
    }

    const q=await query(
      'UPDATE gym_modules SET enabled=$1 WHERE gym_id=$2 AND module_key=$3 RETURNING *',
      [enabled,gym(req),key]
    );
    res.json({module:q.rows[0]});
  }catch(e){next(e);}
});

r.patch('/settings',auth,admin,async(req,res,next)=>{
  try{
    const d=z.object({
      name:z.string().min(2).optional(),
      email:z.string().email().optional(),
      plan_code:z.enum(['trial','monthly','annual']).optional().default('trial'),
      phone:z.string().min(7).refine(
        v=>phoneValue(v).length>=10,'Enter a valid phone number'
      ).optional(),
      password:z.string().min(10).optional(),
      reminder_days_before:z.number().int().min(1).max(7).optional(),
      trial_duration_days:z.number().int().min(1).max(30).optional(),
      timezone:z.string().optional()
    }).parse(req.body);

    const c=await pool.connect();

    try{
      await c.query('BEGIN');

      if(d.name||d.email||d.phone){
        await c.query(`
          UPDATE gyms
          SET name=COALESCE($1,name),
              owner_email=COALESCE($2,owner_email),
              phone=COALESCE($3,phone)
          WHERE id=$4
        `,[d.name,d.email?.toLowerCase(),d.phone?phoneValue(d.phone):null,gym(req)]);

        await c.query(`
          UPDATE users
          SET email=COALESCE($1,email),
              phone=COALESCE($2,phone)
          WHERE id=$3 AND gym_id=$4
        `,[d.email?.toLowerCase(),d.phone?phoneValue(d.phone):null,req.user.id,gym(req)]);
      }

      if(d.password){
        await c.query(
          'UPDATE users SET password_hash=$1 WHERE id=$2 AND gym_id=$3',
          [await bcrypt.hash(d.password,12),req.user.id,gym(req)]
        );
      }

      const settings={
        ...(await c.query(
          'SELECT settings FROM gym_settings WHERE gym_id=$1',
          [gym(req)]
        )).rows[0]?.settings,
        ...Object.fromEntries(
          Object.entries(d).filter(([k])=>
            ['reminder_days_before','trial_duration_days','timezone'].includes(k)
          )
        )
      };

      await c.query(`
        INSERT INTO gym_settings(gym_id,settings)
        VALUES($1,$2)
        ON CONFLICT(gym_id)
        DO UPDATE SET settings=EXCLUDED.settings,updated_at=NOW()
      `,[gym(req),JSON.stringify(settings)]);

      await c.query('COMMIT');
      res.json({message:'Settings updated',settings});
    }catch(e){
      await c.query('ROLLBACK');
      throw e;
    }finally{c.release();}
  }catch(e){next(e);}
});

r.get('/backup',auth,requireSubscription,admin,async(req,res,next)=>{
  try{
    const g=gym(req);
    const tables=[
      'gyms','users','membership_plans','member_subscriptions',
      'attendance_logs','payments','trainers','fitness_classes',
      'class_bookings','equipment','expenses','trial_visitors',
      'gym_settings','gym_modules'
    ];

    const backup={
      format:'ironpulse-backup-v1',
      created_at:new Date().toISOString(),
      data:{}
    };

    for(const t of tables){
      const q=t==='users'
        ?await query(`
          SELECT
            id,gym_id,member_code,full_name,email,phone,role,status,
            whatsapp_opt_in,whatsapp_opt_in_at,created_at,updated_at
          FROM users WHERE gym_id=$1
        `,[g])
        :await query(`SELECT * FROM ${t} WHERE gym_id=$1`,[g]).catch(
          async()=>t==='gyms'
            ?query('SELECT * FROM gyms WHERE id=$1',[g])
            :{rows:[]}
        );

      backup.data[t]=q.rows;
    }

    res.setHeader('Content-Type','application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="ironpulse-${g}-backup.json"`
    );
    res.send(JSON.stringify(backup,null,2));
  }catch(e){next(e);}
});


// Account deletion (15-day grace) + data export (once per 15 days, or during deletion).
r.get('/account/deletion',auth,admin,async(req,res,next)=>{
  try{const q=await query('SELECT deletion_requested_at,deletion_scheduled_at,last_export_at FROM gyms WHERE id=$1',[gym(req)]);
  res.json(q.rows[0]||{});}catch(e){next(e);}
});
r.post('/account/delete',auth,admin,async(req,res,next)=>{
  try{
    const d=z.object({password:z.string().min(1)}).parse(req.body);
    const u=(await query('SELECT password_hash FROM users WHERE id=$1',[req.user.id])).rows[0];
    if(!u||!(await bcrypt.compare(d.password,u.password_hash)))
      return res.status(403).json({message:'Incorrect password.'});
    const q=await query(`UPDATE gyms SET deletion_requested_at=NOW(),deletion_scheduled_at=NOW()+INTERVAL '15 days' WHERE id=$1 RETURNING deletion_scheduled_at`,[gym(req)]);
    res.json({ok:true,deletion_scheduled_at:q.rows[0].deletion_scheduled_at});
  }catch(e){next(e);}
});
r.post('/account/delete/cancel',auth,admin,async(req,res,next)=>{
  try{await query('UPDATE gyms SET deletion_requested_at=NULL,deletion_scheduled_at=NULL WHERE id=$1',[gym(req)]);
  res.json({ok:true});}catch(e){next(e);}
});
r.get('/account/export',auth,admin,async(req,res,next)=>{
  try{
    const g=gym(req);
    const row=(await query('SELECT last_export_at,deletion_requested_at FROM gyms WHERE id=$1',[g])).rows[0];
    if(row?.last_export_at && !row.deletion_requested_at &&
       Date.now()-new Date(row.last_export_at).getTime() < 15*86400000){
      const nextAt=new Date(new Date(row.last_export_at).getTime()+15*86400000);
      return res.status(429).json({message:`Export available again on ${nextAt.toISOString().slice(0,10)}`,next_export_at:nextAt});
    }
    const [members,payments,expenses,trials,subPayments]=await Promise.all([
      query(`SELECT u.full_name,u.created_at AS registered_at,p.name AS plan,ms.total_amount,ms.start_date,ms.end_date,ms.status
        FROM users u LEFT JOIN member_subscriptions ms ON ms.user_id=u.id
        LEFT JOIN membership_plans p ON p.id=ms.plan_id WHERE u.gym_id=$1 AND u.role='member'`,[g]),
      query(`SELECT amount,paid_at,method,description FROM payments WHERE gym_id=$1 AND entry_type='payment' AND status='paid' ORDER BY paid_at`,[g]).catch(()=>({rows:[]})),
      query('SELECT * FROM expenses WHERE gym_id=$1',[g]).catch(()=>({rows:[]})),
      query('SELECT * FROM trial_visitors WHERE gym_id=$1',[g]).catch(()=>({rows:[]})),
      query('SELECT plan_code,amount_paise,status,created_at FROM subscription_payments WHERE gym_id=$1',[g]).catch(()=>({rows:[]})),
    ]);
    await query('UPDATE gyms SET last_export_at=NOW() WHERE id=$1',[g]);
    const d=v=>v?new Date(v).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'}):'-';
    const money=v=>`Rs. ${Number(v||0).toLocaleString('en-IN')}`;
    const pdf=buildTablePdf('IronPulse Data Export',`Exported on ${d(new Date())}`,[
      {title:'Members',columns:[{label:'Member Name',x:40},{label:'Registered',x:190},{label:'Plan',x:280},{label:'Total',x:400},{label:'Expiry',x:480}],
       rows:members.rows.map(m=>[m.full_name,d(m.registered_at),m.plan||'-',money(m.total_amount),d(m.end_date)])},
      {title:'Member Payments',columns:[{label:'Amount Paid',x:40},{label:'Date',x:190},{label:'Method',x:320}],
       rows:payments.rows.map(x=>[money(x.amount),d(x.paid_at),x.method||'-'])},
      {title:'Income and Expenses',columns:[{label:'Item',x:40},{label:'Amount',x:300},{label:'Date',x:430}],
       rows:expenses.rows.map(x=>[x.title||x.category||'Expense',money(x.amount),d(x.expense_date||x.created_at)])},
      {title:'Trial Visitors',columns:[{label:'Name',x:40},{label:'Phone',x:220},{label:'Date',x:380},{label:'Status',x:480}],
       rows:trials.rows.map(x=>[x.full_name||x.name||'-',x.phone||'-',d(x.created_at),x.status||'-'])},
      {title:'Subscription History',columns:[{label:'Plan',x:40},{label:'Amount Paid',x:220},{label:'Date',x:380}],
       rows:subPayments.rows.filter(x=>x.status==='paid').map(x=>[x.plan_code==='annual'?'Annual':'Monthly',money((x.amount_paise||0)/100),d(x.created_at)])},
    ]);
    res.setHeader('Content-Type','application/pdf');
    res.setHeader('Content-Disposition','attachment; filename="ironpulse-export.pdf"');
    res.send(pdf);
  }catch(e){next(e);}
});

r.post('/reset',auth,requireSubscription,admin,async(req,res,next)=>{
  const c=await pool.connect();
  try{
    if(req.body.confirmation!=='RESET MY GYM DATA')
      return res.status(400).json({message:'Type RESET MY GYM DATA to confirm'});

    const g=gym(req);
    await c.query('BEGIN');

    for(const t of [
      'class_bookings','attendance_logs','payment_orders',
      'notification_logs','otp_challenges','payments',
      'member_subscriptions','trial_visitors','expenses',
      'fitness_classes','trainers','equipment'
    ]){
      await c.query(`DELETE FROM ${t} WHERE gym_id=$1`,[g]);
    }

    await c.query(
      "DELETE FROM users WHERE gym_id=$1 AND role IN ('member','trainer')",
      [g]
    );

    await c.query('COMMIT');
    res.json({
      message:'Gym operational data reset. Owner account and settings were retained.'
    });
  }catch(e){
    await c.query('ROLLBACK');
    next(e);
  }finally{c.release();}
});

r.put('/integrations/:provider',auth,admin,async(req,res,next)=>{
  try{
    const provider=req.params.provider;
    let d;

    if(provider==='whatsapp'){
      d=z.object({
        phoneNumberId:z.string().min(3),
        businessAccountId:z.string().optional().default(''),
        accessToken:z.string().min(10),
        apiVersion:z.string().default('v22.0'),
        language:z.string().default('en'),
        renewalTemplate:z.string().min(2),
        trialTemplate:z.string().min(2),
        paymentTemplate:z.string().optional().default('payment_confirmation'),
        otpTemplate:z.string().optional().default(''),
        paymentLinkTemplate:z.string().optional().default('payment_link'),
        webhookVerifyToken:z.string().optional().default(''),
        appSecret:z.string().optional().default('')
      }).parse(req.body);
    }else if(provider==='razorpay'){
      d=z.object({
        keyId:z.string().min(5),
        keySecret:z.string().min(10),
        webhookSecret:z.string().min(10)
      }).parse(req.body);
    }else{
      return res.status(404).json({message:'Provider not supported'});
    }

    await query(`
      INSERT INTO gym_integrations(gym_id,provider,config_encrypted,enabled)
      VALUES($1,$2,$3,true)
      ON CONFLICT(gym_id,provider)
      DO UPDATE SET
        config_encrypted=EXCLUDED.config_encrypted,
        enabled=true,updated_at=NOW()
    `,[gym(req),provider,encrypt(d)]);

    res.json({
      message:`${provider} configuration saved securely`,
      enabled:true
    });
  }catch(e){next(e);}
});

r.get('/integrations/status',auth,async(req,res,next)=>{
  try{
    const q=await query(
      'SELECT provider,enabled,updated_at FROM gym_integrations WHERE gym_id=$1',
      [gym(req)]
    );
    res.json({integrations:q.rows});
  }catch(e){next(e);}
});

// Membership plans.
r.get('/plans',auth,async(req,res,next)=>{
  try{
    res.json({
      plans:(await query(`
        SELECT
          mp.*,
          (
            SELECT COUNT(*)::int
            FROM member_subscriptions ms
            WHERE ms.gym_id=mp.gym_id
              AND ms.plan_id=mp.id
              AND ms.status='active'
                            AND ms.end_date>=CURRENT_DATE
          ) active_subscribers
        FROM membership_plans mp
        WHERE mp.gym_id=$1
        ORDER BY mp.created_at DESC
      `,[gym(req)])).rows
    });
  }catch(e){next(e);}
});

r.post('/plans',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({
      name:z.string().min(2),
      description:z.string().optional().default(''),
      duration_days:z.coerce.number().int().positive(),
      price:z.coerce.number().nonnegative(),
      features:z.array(z.string()).default([]),
      is_active:z.boolean().default(true)
    }).parse(req.body);

    const q=await query(`
      INSERT INTO membership_plans(
        gym_id,name,description,duration_days,price,currency,features,is_active
      )
      VALUES($1,$2,$3,$4,$5,'INR',$6::jsonb,$7)
      RETURNING *
    `,[
      gym(req),d.name,d.description,d.duration_days,
      d.price,JSON.stringify(d.features),d.is_active
    ]);

    res.status(201).json({plan:q.rows[0]});
  }catch(e){next(e);}
});

r.patch('/plans/:id',auth,admin,async(req,res,next)=>{
  try{
    const d=z.object({
      name:z.string().min(2).optional(),
      description:z.string().optional(),
      duration_days:z.coerce.number().int().positive().optional(),
      price:z.coerce.number().nonnegative().optional(),
      features:z.array(z.string()).optional(),
      is_active:z.boolean().optional()
    }).parse(req.body);

    if(d.features)d.features=JSON.stringify(d.features);
    const keys=Object.keys(d);
    if(!keys.length)return res.status(400).json({message:'No updates'});

    const vals=keys.map(k=>d[k]);
    const set=keys.map((k,i)=>k==='features'?`features=$${i+1}::jsonb`:`${k}=$${i+1}`).join(',');

    const q=await query(`
      UPDATE membership_plans
      SET ${set},updated_at=NOW()
      WHERE id=$${keys.length+1} AND gym_id=$${keys.length+2}
      RETURNING *
    `,[...vals,req.params.id,gym(req)]);

    if(!q.rowCount)return res.status(404).json({message:'Plan not found'});
    res.json({plan:q.rows[0]});
  }catch(e){next(e);}
});

// Create a member and, when selected, their first membership.
r.post('/members',auth,staff,async(req,res,next)=>{
  const c=await pool.connect();
  try{
    const d=z.object({
      full_name:z.string().trim().min(2).max(160),
      email:z.string().trim().email().optional().or(z.literal('')),
      phone:z.string().trim().min(7).max(30),
      plan_id:z.string().uuid().optional().or(z.literal('')),
      amount_paid:z.coerce.number().nonnegative().default(0),
      payment_method:z.enum(['cash','upi','bank_transfer','card','online']).default('cash'),
      whatsapp_opt_in:z.boolean().default(false)
    }).parse(req.body);
    await c.query('BEGIN');
    const email=d.email?d.email.toLowerCase():null;
    if(email){
      const duplicate=await c.query(
        'SELECT id FROM users WHERE gym_id=$1 AND lower(email)=lower($2) AND role=\'member\'',
        [gym(req),email]
      );
      if(duplicate.rowCount)throw Object.assign(new Error('A member with this email already exists'),{status:409});
    }
    const duplicatePhone=await c.query(
      'SELECT id FROM users WHERE gym_id=$1 AND phone=$2 AND role=\'member\'',
      [gym(req),phoneValue(d.phone)]
    );
    if(duplicatePhone.rowCount)throw Object.assign(new Error('A member with this phone number already exists'),{status:409});

    let plan=null;
    if(d.plan_id){
      const p=await c.query('SELECT * FROM membership_plans WHERE id=$1 AND gym_id=$2 AND is_active=true',[d.plan_id,gym(req)]);
      if(!p.rowCount)throw Object.assign(new Error('Selected membership plan not found'),{status:404});
      plan=p.rows[0];
      if(d.amount_paid>Number(plan.price))throw Object.assign(new Error('Amount paid cannot exceed the plan price'),{status:400});
    }else if(d.amount_paid>0){
      throw Object.assign(new Error('Select a membership plan before recording an amount paid'),{status:400});
    }

    const tempPassword=crypto.randomBytes(24).toString('hex');
    const member=(await c.query(`
      INSERT INTO users(gym_id,member_code,full_name,email,password_hash,phone,role,status,whatsapp_opt_in)
      VALUES($1,$2,$3,$4,$5,$6,'member','active',$7)
      RETURNING id,member_code,full_name,email,phone,role,status,whatsapp_opt_in,created_at
    `,[gym(req),memberCode(),d.full_name,email,await bcrypt.hash(tempPassword,12),phoneValue(d.phone),d.whatsapp_opt_in])).rows[0];

    let subscription=null;
    let initialPaymentId=null;
    if(plan){
      subscription=(await c.query(`
        INSERT INTO member_subscriptions(gym_id,user_id,plan_id,start_date,end_date,status,total_amount)
        VALUES($1,$2,$3,CURRENT_DATE,CURRENT_DATE+($4-1),'active',$5) RETURNING *
      `,[gym(req),member.id,plan.id,plan.duration_days,plan.price])).rows[0];
      if(d.amount_paid>0){
        const pay=(await c.query(`
          INSERT INTO payments(gym_id,invoice_number,user_id,subscription_id,amount,total_amount,payment_method,status,paid_at,description,entry_type,recorded_by)
          VALUES($1,$2,$3,$4,$5,$5,$6,'paid',NOW(),$7,'payment',$8)
          RETURNING id
        `,[gym(req),invoiceNumber(),member.id,subscription.id,d.amount_paid,d.payment_method,`${plan.name} membership payment`,req.user.id])).rows[0];
        initialPaymentId=pay.id;
      }
    }
    await c.query('COMMIT');
    if(initialPaymentId&&plan){
      await queuePaymentConfirmation({
        gymId:gym(req),paymentId:initialPaymentId,memberId:member.id,
        amount:d.amount_paid,method:d.payment_method,
        remainingBalance:Number(plan.price)-d.amount_paid
      });
    }
    res.status(201).json({member,subscription,total_amount:plan?Number(plan.price):0,amount_paid:d.amount_paid,pending_amount:plan?Number(plan.price)-d.amount_paid:0});
  }catch(e){await c.query('ROLLBACK').catch(()=>{});next(e);}
  finally{c.release();}
});

// Update basic member details, scoped to the authenticated gym.
r.patch('/members/:id',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({
      full_name:z.string().trim().min(2).max(160).optional(),
      email:z.string().trim().email().nullable().optional(),
      phone:z.string().trim().min(7).max(30).optional(),
      whatsapp_opt_in:z.boolean().optional(),
      status:z.enum(['active','frozen','inactive']).optional()
    }).parse(req.body);
    if(!Object.keys(d).length)return res.status(400).json({message:'No updates supplied'});
    if(d.email)d.email=d.email.toLowerCase();
    if(d.phone)d.phone=phoneValue(d.phone);
    const keys=Object.keys(d),values=keys.map(k=>d[k]);
    const sets=keys.map((k,i)=>`${k}=$${i+1}`).join(',');
    const q=await query(`UPDATE users SET ${sets},updated_at=NOW() WHERE id=$${keys.length+1} AND gym_id=$${keys.length+2} AND role='member' RETURNING id,member_code,full_name,email,phone,status,whatsapp_opt_in`,[...values,req.params.id,gym(req)]);
    if(!q.rowCount)return res.status(404).json({message:'Member not found'});
    res.json({member:q.rows[0]});
  }catch(e){next(e);}
});

// Member directory with actual collected payments and outstanding balance.
r.get('/members',auth,staff,async(req,res,next)=>{
  try{
    const s=String(req.query.search||'').trim();
    const status=String(req.query.status||'');

    const q=await query(`
      SELECT
        u.id,u.member_code,u.full_name,u.email,u.phone,u.whatsapp_opt_in,
        CASE
          WHEN u.status='frozen' THEN 'frozen'
          WHEN ms.end_date<CURRENT_DATE AND ms.status='active' THEN 'expired'
          ELSE u.status
        END status,
        u.created_at,
        ms.id subscription_id,
        ms.plan_id,ms.start_date,ms.end_date,
        ms.status subscription_status,
        mp.name plan_name,
        ms.total_amount,
        -- Balances cover ALL of the member's subscriptions, so debt left
        -- on an old membership stays visible (and payable) after renewal.
        -- Plan/expiry above still describe the latest subscription.
        COALESCE(bal.total_paid,0)::numeric(12,2) total_paid,
        COALESCE(bal.pending_amount,0)::numeric(12,2) pending_amount,
        GREATEST(
          COALESCE(ms.total_amount,0)-COALESCE(paid.total_paid,0),0
        )::numeric(12,2) latest_pending_amount,
        CASE
          WHEN ms.id IS NULL THEN 'no_membership'
          WHEN COALESCE(bal.pending_amount,0)=0 THEN 'fully_paid'
          WHEN COALESCE(bal.total_paid,0)=0 THEN 'pending'
          ELSE 'partial'
        END payment_status
      FROM users u
      LEFT JOIN LATERAL(
        SELECT *
        FROM member_subscriptions
        WHERE gym_id=u.gym_id AND user_id=u.id
        ORDER BY created_at DESC
        LIMIT 1
      ) ms ON TRUE
      LEFT JOIN membership_plans mp
        ON mp.id=ms.plan_id AND mp.gym_id=u.gym_id
      LEFT JOIN LATERAL(
        SELECT COALESCE(SUM(total_amount),0) total_paid
        FROM payments
        WHERE gym_id=u.gym_id
          AND user_id=u.id
          AND subscription_id=ms.id
          AND entry_type='payment'
          AND status='paid'
      ) paid ON TRUE
      LEFT JOIN LATERAL(
        SELECT
          COALESCE(SUM(COALESCE(p2.total_paid,0)),0) total_paid,
          COALESCE(SUM(GREATEST(
            COALESCE(ms2.total_amount,0)-COALESCE(p2.total_paid,0),0
          )),0) pending_amount
        FROM member_subscriptions ms2
        LEFT JOIN LATERAL(
          SELECT COALESCE(SUM(total_amount),0) total_paid
          FROM payments
          WHERE gym_id=ms2.gym_id
            AND user_id=ms2.user_id
            AND subscription_id=ms2.id
            AND entry_type='payment'
            AND status='paid'
        ) p2 ON TRUE
        WHERE ms2.gym_id=u.gym_id AND ms2.user_id=u.id
      ) bal ON TRUE
      WHERE u.gym_id=$1
        AND u.role='member'
        AND ($3='inactive' OR u.status<>'inactive')
        AND (
          $2='' OR u.full_name ILIKE '%'||$2||'%'
          OR u.phone ILIKE '%'||$2||'%'
          OR u.member_code ILIKE '%'||$2||'%'
        )
        AND (
          $3='' OR $3='all'
          OR (
            CASE
              WHEN u.status='frozen' THEN 'frozen'
              WHEN ms.end_date<CURRENT_DATE AND ms.status='active' THEN 'expired'
              ELSE u.status
            END
          )=$3
        )
      ORDER BY u.created_at DESC
      LIMIT 500
    `,[gym(req),s,status]);

    res.json({members:q.rows});
  }catch(e){next(e);}
});

// Assign or renew membership. Amount paid is a real transaction;
// pending balance is derived from total_amount minus successful payments.
r.post('/members/:id/subscriptions',auth,staff,async(req,res,next)=>{
  const c=await pool.connect();

  try{
    const d=z.object({
      plan_id:z.string().uuid(),
      payment_method:z.enum([
        'cash','upi','bank_transfer','card','online'
      ]).default('cash'),
      amount_paid:z.coerce.number().nonnegative().default(0),
      start_date:z.string().optional()
    }).parse(req.body);

    await c.query('BEGIN');

    const p=await c.query(`
      SELECT *
      FROM membership_plans
      WHERE id=$1 AND gym_id=$2 AND is_active=true
    `,[d.plan_id,gym(req)]);

    if(!p.rowCount)
      throw Object.assign(new Error('Plan not found'),{status:404});

    const u=await c.query(`
      SELECT id
      FROM users
      WHERE id=$1 AND gym_id=$2 AND role='member'
      FOR UPDATE
    `,[req.params.id,gym(req)]);

    if(!u.rowCount)
      throw Object.assign(new Error('Member not found'),{status:404});

    const plan=p.rows[0];
    const price=Number(plan.price);

    if(d.amount_paid>price)
      throw Object.assign(
        new Error('Amount paid cannot exceed the plan price'),
        {status:400}
      );

    const start=d.start_date||null;

    await c.query(`
      UPDATE member_subscriptions
      SET status='expired'
      WHERE gym_id=$1 AND user_id=$2 AND status='active'
    `,[gym(req),req.params.id]);

    const sub=(await c.query(`
      INSERT INTO member_subscriptions(
        gym_id,user_id,plan_id,start_date,end_date,status,total_amount
      )
      VALUES(
        $1,$2,$3,COALESCE($4::date,CURRENT_DATE),
        COALESCE($4::date,CURRENT_DATE)+($5-1),'active',$6
      )
      RETURNING *
    `,[
      gym(req),req.params.id,d.plan_id,start,
      plan.duration_days,price
    ])).rows[0];

    await c.query(
      "UPDATE users SET status='active' WHERE id=$1 AND gym_id=$2",
      [req.params.id,gym(req)]
    );

    let initialPaymentId=null;
    if(d.amount_paid>0){
      const pay=(await c.query(`
        INSERT INTO payments(
          gym_id,invoice_number,user_id,subscription_id,
          amount,total_amount,payment_method,status,paid_at,
          description,entry_type,recorded_by
        )
        VALUES($1,$2,$3,$4,$5,$5,$6,'paid',NOW(),$7,'payment',$8)
        RETURNING id
      `,[
        gym(req),invoiceNumber(),req.params.id,sub.id,
        d.amount_paid,d.payment_method,
        `${plan.name} membership payment`,req.user.id
      ])).rows[0];
      initialPaymentId=pay.id;
    }

    await c.query('COMMIT');

    if(initialPaymentId){
      // Remaining balance across all of the member's memberships.
      const bal=await query(`
        SELECT COALESCE(SUM(GREATEST(ms.total_amount-COALESCE(p.paid,0),0)),0) due
        FROM member_subscriptions ms
        LEFT JOIN (
          SELECT subscription_id,SUM(total_amount) paid FROM payments
          WHERE gym_id=$1 AND entry_type='payment' AND status='paid'
          GROUP BY subscription_id
        ) p ON p.subscription_id=ms.id
        WHERE ms.gym_id=$1 AND ms.user_id=$2
      `,[gym(req),req.params.id]).catch(()=>({rows:[{due:price-d.amount_paid}]}));
      await queuePaymentConfirmation({
        gymId:gym(req),paymentId:initialPaymentId,memberId:req.params.id,
        amount:d.amount_paid,method:d.payment_method,
        remainingBalance:Number(bal.rows[0].due)
      });
    }

    res.status(201).json({
      subscription:sub,
      total_amount:price,
      amount_paid:d.amount_paid,
      pending_amount:price-d.amount_paid
    });
  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    next(e);
  }finally{c.release();}
});
// Attendance.
r.get('/attendance',auth,staff,async(req,res,next)=>{
  try{
    const active=String(req.query.activeOnly)==='true';

    const q=await query(`
      SELECT
        a.*,u.full_name,u.member_code,u.phone,mp.name plan_name
      FROM attendance_logs a
      JOIN users u ON u.id=a.user_id AND u.gym_id=a.gym_id
      LEFT JOIN LATERAL(
        SELECT plan_id
        FROM member_subscriptions ms
        WHERE ms.gym_id=a.gym_id AND ms.user_id=a.user_id
        ORDER BY created_at DESC
        LIMIT 1
      ) ms ON TRUE
      LEFT JOIN membership_plans mp
        ON mp.id=ms.plan_id AND mp.gym_id=a.gym_id
      WHERE a.gym_id=$1
        AND a.attendance_date=CURRENT_DATE
        AND ($2=false OR a.check_out_time IS NULL)
      ORDER BY a.check_in_time DESC
      LIMIT 300
    `,[gym(req),active]);

    res.json({logs:q.rows});
  }catch(e){next(e);}
});

r.post('/attendance/check-in',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({
      member_id:z.string().optional(),
      identifier:z.string().optional(),
      check_in_method:z.enum([
        'front_desk','member_code','qr_code'
      ]).default('front_desk')
    }).refine(v=>v.member_id||v.identifier).parse(req.body);

    const ident=d.member_id||d.identifier;

    const m=await query(`
      SELECT id,status,full_name,member_code
      FROM users
      WHERE gym_id=$1 AND role='member'
        AND (
          id::text=$2 OR lower(member_code)=lower($2)
          OR lower(email)=lower($2) OR phone=$2
        )
    `,[gym(req),ident]);

    if(!m.rowCount||m.rows[0].status!=='active')
      return res.status(404).json({message:'Active member not found'});

    const sub=await query(`
      SELECT id
      FROM member_subscriptions
      WHERE gym_id=$1 AND user_id=$2
        AND status='active' AND end_date>=CURRENT_DATE
      ORDER BY end_date DESC
      LIMIT 1
    `,[gym(req),m.rows[0].id]);

    if(!sub.rowCount)
      return res.status(403).json({
        message:'Membership expired. Renew membership before check-in.'
      });

    const existing=await query(`
      SELECT id
      FROM attendance_logs
      WHERE gym_id=$1 AND user_id=$2 AND attendance_date=CURRENT_DATE
    `,[gym(req),m.rows[0].id]);

    if(existing.rowCount)
            return res.status(409).json({message:'Member is already checked in'});

    const q=await query(`
      INSERT INTO attendance_logs(
        gym_id,user_id,check_in_method,verified_by
      )
      VALUES($1,$2,$3,$4)
      RETURNING *
    `,[gym(req),m.rows[0].id,d.check_in_method,req.user.id]);

    res.status(201).json({
      log:{
        ...q.rows[0],
        full_name:m.rows[0].full_name,
        member_code:m.rows[0].member_code
      }
    });
  }catch(e){next(e);}
});

r.patch('/attendance/:id/check-out',auth,staff,async(req,res,next)=>{
  try{
    const q=await query(`
      UPDATE attendance_logs
      SET check_out_time=NOW()
      WHERE id=$1 AND gym_id=$2 AND check_out_time IS NULL
      RETURNING *
    `,[req.params.id,gym(req)]);

    if(!q.rowCount)
      return res.status(404).json({message:'Open attendance record not found'});

    res.json({log:q.rows[0]});
  }catch(e){next(e);}
});

// Attendance history for one member.
r.get('/members/:id/attendance',auth,staff,async(req,res,next)=>{
  try{
    const member=await query("SELECT id FROM users WHERE id=$1 AND gym_id=$2 AND role='member'",[req.params.id,gym(req)]);
    if(!member.rowCount)return res.status(404).json({message:'Member not found'});
    const q=await query(`SELECT * FROM attendance_logs WHERE gym_id=$1 AND user_id=$2 ORDER BY attendance_date DESC,check_in_time DESC LIMIT 200`,[gym(req),req.params.id]);
    res.json({logs:q.rows,attendance:q.rows});
  }catch(e){next(e);}
});

// Payment records and Razorpay checkout.
const paymentAccess=[auth,requireSubscription,moduleGate('payments')];

// Payment history for one member, including the staff member who recorded it.
r.get('/members/:id/payments',...paymentAccess,staff,async(req,res,next)=>{
  try{
    const member=await query("SELECT id FROM users WHERE id=$1 AND gym_id=$2 AND role='member'",[req.params.id,gym(req)]);
    if(!member.rowCount)return res.status(404).json({message:'Member not found'});
    const q=await query(`
      SELECT p.*,u.full_name recorded_by_name
      FROM payments p
      LEFT JOIN users u ON u.id=p.recorded_by AND u.gym_id=p.gym_id
      WHERE p.gym_id=$1 AND p.user_id=$2
      ORDER BY COALESCE(p.paid_at,p.created_at) DESC,p.created_at DESC
      LIMIT 200
    `,[gym(req),req.params.id]);
    res.json({payments:q.rows});
  }catch(e){next(e);}
});

// Only actual payment transactions appear in the Payments page.
// Balance placeholders are not transactions received from a member.
r.get('/payments',...paymentAccess,staff,async(req,res,next)=>{
  try{
    const q=await query(`
      SELECT
        p.*,
        COALESCE(u.full_name,tv.full_name) full_name,
        COALESCE(u.member_code,'TRIAL') member_code
      FROM payments p
      LEFT JOIN users u ON u.id=p.user_id AND u.gym_id=p.gym_id
      LEFT JOIN trial_visitors tv ON tv.id=p.trial_visitor_id AND tv.gym_id=p.gym_id
      WHERE p.gym_id=$1
        AND (
          p.entry_type='payment'
          OR (p.entry_type='balance' AND p.status='pending')
        )
      ORDER BY p.created_at DESC
      LIMIT 500
    `,[gym(req)]);

    res.json({payments:q.rows});
  }catch(e){next(e);}
});


// Optional payment date (YYYY-MM-DD) for recording a receipt received on
// an earlier day. Future dates are rejected; paid_at is stored at midday
// so timezone conversion cannot shift the revenue month.
export function validatePaymentDate(value){
  if(value===undefined||value===null||value==='')return null;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return 'Payment date must be in YYYY-MM-DD format';
  const parsed=new Date(`${value}T12:00:00Z`);
  if(Number.isNaN(parsed.getTime())||parsed.toISOString().slice(0,10)!==value)
    return 'Payment date is not a valid calendar date';
  const todayIst=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata'}).format(new Date());
  if(value>todayIst)return 'Payment date cannot be in the future';
  if(value<'2000-01-01')return 'Payment date is too far in the past';
  return null;
}

// Record a payment against the member's outstanding balances, oldest
// subscription first, so debt left on an old membership is payable after
// renewal. A paid amount spanning two subscriptions is split into one
// receipt row per subscription. This does not create/renew a membership.
r.post('/payments',...paymentAccess,staff,async(req,res,next)=>{
  const c=await pool.connect();

  try{
    const d=z.object({
      member_id:z.string().uuid(),
      amount:z.coerce.number().positive(),
      payment_method:z.enum([
        'cash','upi','bank_transfer','card','online'
      ]),
      status:z.enum(['paid','pending']).default('paid'),
      description:z.string().max(500).optional(),
      payment_date:z.string().optional(),
      reference:z.string().max(80).optional()
    }).parse(req.body);

    const dateError=validatePaymentDate(d.payment_date);
    if(dateError)
      throw Object.assign(new Error(dateError),{status:400});

    const amount=Math.round(d.amount*100)/100;

    await c.query('BEGIN');

    const member=await c.query(`
      SELECT id
      FROM users
      WHERE id=$1 AND gym_id=$2 AND role='member'
      FOR UPDATE
    `,[d.member_id,gym(req)]);

    if(!member.rowCount)
      throw Object.assign(new Error('Member not found'),{status:404});

    const subs=await c.query(`
      SELECT
        ms.id,
        ms.total_amount,
        COALESCE(paid.total_paid,0) total_paid
      FROM member_subscriptions ms
      LEFT JOIN LATERAL(
        SELECT COALESCE(SUM(total_amount),0) total_paid
        FROM payments
        WHERE gym_id=ms.gym_id
          AND user_id=ms.user_id
          AND subscription_id=ms.id
          AND entry_type='payment'
          AND status='paid'
      ) paid ON TRUE
      WHERE ms.gym_id=$1 AND ms.user_id=$2
      ORDER BY ms.created_at ASC,ms.id ASC
      FOR UPDATE OF ms
    `,[gym(req),d.member_id]);

    if(!subs.rowCount)
      throw Object.assign(
        new Error('This member has no membership'),
        {status:400}
      );

    const balances=subs.rows.map(row=>({
      id:row.id,
      total:Number(row.total_amount),
      received:Number(row.total_paid),
      outstanding:Math.max(
        0,Number(row.total_amount)-Number(row.total_paid)
      )
    }));

    const totalPrice=balances.reduce((sum,b)=>sum+b.total,0);
    const totalReceived=balances.reduce((sum,b)=>sum+b.received,0);
    const totalOutstanding=balances.reduce(
      (sum,b)=>sum+b.outstanding,0
    );

    if(totalOutstanding<=0)
      throw Object.assign(
        new Error('This membership is already fully paid'),
        {status:400}
      );

    if(amount>totalOutstanding)
      throw Object.assign(
        new Error(
          `Amount cannot exceed the outstanding balance of ₹${totalOutstanding.toFixed(2)}`
        ),
        {status:400}
      );

    // Allocate oldest-first. A pending invoice is a single row against
    // the oldest outstanding subscription, capped at that balance so
    // pending rows cannot over-commit the member's total dues.
    const allocations=[];
    let remaining=amount;
    for(const b of balances){
      if(remaining<=0)break;
      if(b.outstanding<=0)continue;
      const allocated=d.status==='pending'
        ?Math.min(remaining,b.outstanding)
        :Math.min(remaining,b.outstanding);
      allocations.push({subscription_id:b.id,amount:allocated});
      remaining=Math.round((remaining-allocated)*100)/100;
      if(d.status==='pending')break;
    }

    if(d.status==='pending'&&remaining>0)
      throw Object.assign(
        new Error(
          `A pending invoice cannot exceed the oldest outstanding balance of ₹${allocations[0].amount.toFixed(2)}. Record it as paid, or split it across memberships.`
        ),
        {status:400}
      );

    // Duplicate-collection guard: settling manually while a Razorpay
    // link for the same balance is live could double-charge the member.
    if(d.status==='paid'){
      for(const a of allocations)
        await guardSubscriptionLiveLinks(c,gym(req),a.subscription_id);
    }

    const payments=[];
    for(const a of allocations){
      const payment=await c.query(`
        INSERT INTO payments(
          gym_id,invoice_number,user_id,subscription_id,
          amount,total_amount,payment_method,status,paid_at,
          description,entry_type,recorded_by
        )
        VALUES(
          $1,$2,$3,$4,$5,$5,$6,$7::varchar,
          CASE
            WHEN $7::varchar<>'paid' THEN NULL
            WHEN $10::date IS NOT NULL THEN $10::date+TIME '12:00'
            ELSE NOW()
          END,
          $8,'payment',$9
        )
        RETURNING *
      `,[
        gym(req),
        invoiceNumber(),
        d.member_id,
        a.subscription_id,
        a.amount,
        d.payment_method,
        d.status,
        (d.description||'Membership payment')+
          (d.reference?` (Ref: ${d.reference})`:''),
        req.user.id,
        d.payment_date||null
      ]);
      payments.push(payment.rows[0]);
    }

    await c.query('COMMIT');

    if(d.status==='paid'&&payments.length){
      await queuePaymentConfirmation({
        gymId:gym(req),
        paymentId:payments[0].id,
        memberId:d.member_id,
        amount,
        method:d.payment_method,
        paymentDate:d.payment_date||undefined,
        remainingBalance:Math.max(0,totalOutstanding-amount)
      });
    }

    res.status(201).json({
      payment:payments[0],
      payments,
      allocations,
      total_amount:totalPrice,
      total_paid:totalReceived+(d.status==='paid'?amount:0),
      pending_amount:Math.max(
        0,totalOutstanding-(d.status==='paid'?amount:0)
      )
    });
  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    next(e);
  }finally{c.release();}
});

// Downloadable PDF receipt for one recorded payment. Gym-scoped:
// another gym's payment id returns 404, never the file.
r.get('/payments/:id/receipt.pdf',...paymentAccess,staff,async(req,res,next)=>{
  try{
    const q=await query(`
      SELECT p.*,u.full_name member_name,u.phone member_phone,
             mp.name plan_name,ms.total_amount subscription_total,
             g.name gym_name,
             (SELECT COALESCE(SUM(p2.total_amount),0) FROM payments p2
              WHERE p2.gym_id=p.gym_id AND p2.subscription_id=p.subscription_id
                AND p2.entry_type='payment' AND p2.status='paid'
                AND (p2.paid_at<p.paid_at OR (p2.paid_at=p.paid_at AND p2.created_at<p.created_at))
             ) previously_paid
      FROM payments p
      JOIN gyms g ON g.id=p.gym_id
      LEFT JOIN users u ON u.id=p.user_id AND u.gym_id=p.gym_id
      LEFT JOIN member_subscriptions ms ON ms.id=p.subscription_id AND ms.gym_id=p.gym_id
      LEFT JOIN membership_plans mp ON mp.id=ms.plan_id AND mp.gym_id=p.gym_id
      WHERE p.id=$1 AND p.gym_id=$2 AND p.entry_type='payment' AND p.status='paid'
    `,[req.params.id,gym(req)]);
    if(!q.rowCount)return res.status(404).json({message:'Payment not found'});
    const p=q.rows[0];
    const settings=(await query('SELECT settings FROM gym_settings WHERE gym_id=$1',[gym(req)]))
      .rows[0]?.settings||{};
    const total=Number(p.subscription_total||p.total_amount);
    const previouslyPaid=Number(p.previously_paid||0);
    const received=Number(p.total_amount);
    const refMatch=String(p.description||'').match(/\(Ref: ([^)]+)\)/);
    const pdf=buildReceiptPdf({
      gymName:p.gym_name,
      gymContact:[settings.phone,settings.email].filter(Boolean).join(' · '),
      receiptNumber:p.invoice_number,
      memberName:p.member_name||'Member',
      memberPhone:p.member_phone||'',
      planName:p.plan_name||'',
      paymentDate:p.paid_at?new Date(p.paid_at).toLocaleDateString('en-IN'):'',
      totalAmount:total,
      previouslyPaid,
      amountReceived:received,
      remainingBalance:Math.max(0,total-previouslyPaid-received),
      method:p.payment_method,
      reference:refMatch?refMatch[1]:''
    });
    res.setHeader('Content-Type','application/pdf');
    res.setHeader('Content-Disposition',`attachment; filename="receipt-${p.invoice_number}.pdf"`);
    res.send(pdf);
  }catch(e){next(e);}
});

// Validate the gym's WhatsApp credentials against Meta without sending
// a message: reads the phone-number node with the stored token.

// Meta Embedded Signup: gym connects its own WhatsApp account.
// Behind feature flag until Tech Provider/App Review approvals complete.
r.get('/integrations/whatsapp/status',auth,async(req,res,next)=>{
  try{
    const cfg=await integration(gym(req),'whatsapp').catch(()=>null);
    res.json({connected:!!cfg,phone_number_id:cfg?.phoneNumberId||null,
      embedded_signup_enabled:process.env.WHATSAPP_EMBEDDED_SIGNUP_ENABLED==='true'});
  }catch(e){next(e);}
});
r.get('/integrations/whatsapp/pending',auth,async(req,res,next)=>{
  try{
    const {rows}=await query(`SELECT id,recipient,kind,status,payload,sent_at AS created_at FROM notification_logs
      WHERE gym_id=$1 AND status IN ('scheduled','failed') ORDER BY sent_at DESC LIMIT 50`,[gym(req)]);
    res.json({pending:rows.map(x=>({id:x.id,phone:x.recipient,kind:x.kind,status:x.status,
      message:fallbackMessage(x),created_at:x.created_at}))});
  }catch(e){next(e);}
});
r.post('/integrations/whatsapp/pending/:id/mark-sent',auth,admin,async(req,res,next)=>{
  try{
    const {rowCount}=await query(`UPDATE notification_logs SET status='sent',error='manual_whatsapp'
      WHERE id=$1 AND gym_id=$2 AND status IN ('scheduled','failed')`,[req.params.id,gym(req)]);
    if(!rowCount)return res.status(404).json({message:'Message not found'});
    res.json({ok:true});
  }catch(e){next(e);}
});
function fallbackMessage(x){
  const p=x.payload||{};
  if(x.kind==='payment_confirmation')return `Hello ${p.member_name||''}, payment of Rs. ${p.amount||''} received at ${p.gym_name||'your gym'} via ${p.method||''}. Remaining balance: Rs. ${p.remaining_balance??0}. Thank you!`;
  if(x.kind==='membership_renewal')return `Hello, your gym membership expires tomorrow. Please renew to continue your workouts.`;
  if(x.kind==='membership_expired')return `Hello, your gym membership has expired. Please renew to continue your workouts.`;
  if(x.kind==='trial_ended')return `Hello, your trial has ended. Join us with a membership to continue your fitness journey!`;
  return 'Hello from your gym!';
}
r.post('/integrations/whatsapp/embedded-signup',auth,admin,async(req,res,next)=>{
  try{
    if(process.env.WHATSAPP_EMBEDDED_SIGNUP_ENABLED!=='true')
      return res.status(503).json({message:'WhatsApp Embedded Signup is not enabled yet. Meta approval is pending.'});
    const d=z.object({code:z.string().min(10),waba_id:z.string().min(3),phone_number_id:z.string().min(3)}).parse(req.body);
    const appId=process.env.META_APP_ID, appSecret=process.env.META_APP_SECRET;
    if(!appId||!appSecret)return res.status(503).json({message:'Meta app is not configured on the server.'});
    const tok=await (await fetch(`https://graph.facebook.com/v22.0/oauth/access_token?client_id=${appId}&client_secret=${appSecret}&code=${encodeURIComponent(d.code)}`)).json();
    if(!tok.access_token)return res.status(502).json({message:'Meta authorization failed.'});
    // Subscribe our app to the gym WABA for webhooks.
    await fetch(`https://graph.facebook.com/v22.0/${d.waba_id}/subscribed_apps`,{method:'POST',headers:{Authorization:`Bearer ${tok.access_token}`}});
    const cfg={phoneNumberId:d.phone_number_id,businessAccountId:d.waba_id,accessToken:tok.access_token,
      apiVersion:'v22.0',language:'en',paymentTemplate:'payment_confirmation',
      renewalTemplate:'membership_renewal',trialTemplate:'trial_ended',
      webhookVerifyToken:process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN||'',appSecret};
    await query(`INSERT INTO gym_integrations(gym_id,provider,config_encrypted,enabled)
      VALUES($1,'whatsapp',$2,true) ON CONFLICT(gym_id,provider)
      DO UPDATE SET config_encrypted=EXCLUDED.config_encrypted,enabled=true,updated_at=NOW()`,
      [gym(req),encrypt(cfg)]);
    res.json({ok:true,connected:true});
  }catch(e){next(e);}
});
r.post('/integrations/whatsapp/disconnect',auth,admin,async(req,res,next)=>{
  try{
    await query("UPDATE gym_integrations SET enabled=false,updated_at=NOW() WHERE gym_id=$1 AND provider='whatsapp'",[gym(req)]);
    res.json({ok:true,connected:false});
  }catch(e){next(e);}
});

r.post('/integrations/whatsapp/validate',auth,admin,async(req,res,next)=>{
  try{
    const cfg=await whatsappConfig(gym(req));
    if(!cfg)return res.status(409).json({message:'WhatsApp is not configured or the module is disabled'});
    const resp=await fetch(
      `https://graph.facebook.com/${cfg.apiVersion||'v22.0'}/${cfg.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`,
      {headers:{Authorization:`Bearer ${cfg.accessToken}`}}
    );
    const data=await resp.json().catch(()=>({}));
    if(!resp.ok)
      return res.status(502).json({message:data.error?.message||'Meta rejected these credentials'});
    res.json({ok:true,display_phone_number:data.display_phone_number||null,verified_name:data.verified_name||null,quality_rating:data.quality_rating||null});
  }catch(e){next(e);}
});

// Meta WhatsApp webhook: verification handshake + delivery statuses.
// Each gym configures its own verify token (and optional app secret);
// status updates are matched by provider message id.
async function whatsappConfigs(){
  const q=await query(
    "SELECT gym_id,config_encrypted FROM gym_integrations WHERE provider='whatsapp' AND enabled=true"
  );
  return q.rows.map(row=>{
    try{return {gymId:row.gym_id,cfg:decrypt(row.config_encrypted)};}
    catch{return null;}
  }).filter(Boolean);
}

r.get('/whatsapp/webhook',async(req,res)=>{
  const mode=req.query['hub.mode'];
  const token=req.query['hub.verify_token'];
  const challenge=req.query['hub.challenge'];
  if(mode!=='subscribe'||!token)return res.sendStatus(403);
  const configs=await whatsappConfigs().catch(()=>[]);
  const match=configs.some(({cfg})=>cfg.webhookVerifyToken&&safeEqual(cfg.webhookVerifyToken,token));
  if(!match)return res.sendStatus(403);
  res.status(200).send(String(challenge||''));
});

r.post('/whatsapp/webhook',async(req,res)=>{
  try{
    const configs=await whatsappConfigs().catch(()=>[]);
    const signature=req.headers['x-hub-signature-256'];
    const secrets=configs.map(({cfg})=>cfg.appSecret).filter(Boolean);
    if(secrets.length&&req.rawBody){
      const valid=secrets.some(secret=>{
        const expected='sha256='+crypto.createHmac('sha256',secret).update(req.rawBody).digest('hex');
        return safeEqual(expected,signature||'');
      });
      if(!valid)return res.sendStatus(403);
    }
    const statuses=[];
    for(const entry of req.body?.entry||[])
      for(const change of entry.changes||[])
        for(const st of change.value?.statuses||[])statuses.push(st);
    for(const st of statuses){
      await query(
        `UPDATE notification_logs
         SET delivery_status=$2,
             status=CASE WHEN $2='failed' THEN 'failed' ELSE status END,
             error=CASE WHEN $2='failed' THEN $3 ELSE error END
         WHERE provider_message_id=$1`,
        [st.id,st.status,st.errors?.[0]?.title||null]
      ).catch(()=>{});
    }
    res.sendStatus(200);
  }catch{
    res.sendStatus(200); // never make Meta retry-storm on our bug
  }
});

// Create a Razorpay link only for an outstanding balance, allocated to
// the oldest subscription with dues (old debt first, like cash payments).
r.post('/payments/link',...paymentAccess,staff,async(req,res,next)=>{
  const c=await pool.connect();

  try{
    const d=z.object({
      member_id:z.string().uuid(),
      amount:z.coerce.number().positive(),
      description:z.string().optional()
    }).parse(req.body);

    const enabled=await query(`
      SELECT enabled
      FROM gym_modules
      WHERE gym_id=$1 AND module_key='online_payments'
    `,[gym(req)]);

    if(!enabled.rowCount||!enabled.rows[0].enabled)
      throw Object.assign(
        new Error('Enable online payments in Settings first'),
        {status:403}
      );

    const cfg=await integration(gym(req),'razorpay');

    if(!cfg)
      throw Object.assign(
        new Error('Configure Razorpay in Settings first'),
        {status:409}
      );

    await c.query('BEGIN');

    const member=await c.query(`
      SELECT id,full_name,phone,email,whatsapp_opt_in
      FROM users
      WHERE id=$1 AND gym_id=$2 AND role='member'
      FOR UPDATE
    `,[d.member_id,gym(req)]);

    if(!member.rowCount)
      throw Object.assign(new Error('Member not found'),{status:404});

    const subs=await c.query(`
      SELECT
        ms.id,
        ms.total_amount,
        COALESCE(paid.total_paid,0) total_paid
      FROM member_subscriptions ms
      LEFT JOIN LATERAL(
        SELECT COALESCE(SUM(total_amount),0) total_paid
        FROM payments
        WHERE gym_id=ms.gym_id
          AND user_id=ms.user_id
          AND subscription_id=ms.id
          AND entry_type='payment'
          AND status='paid'
      ) paid ON TRUE
      WHERE ms.gym_id=$1 AND ms.user_id=$2
      ORDER BY ms.created_at ASC,ms.id ASC
      FOR UPDATE OF ms
    `,[gym(req),d.member_id]);

    if(!subs.rowCount)
      throw Object.assign(
        new Error('This member has no membership'),
        {status:400}
      );

    const balances=subs.rows.map(row=>({
      id:row.id,
      total:Number(row.total_amount),
      received:Number(row.total_paid),
      outstanding:Math.max(
        0,Number(row.total_amount)-Number(row.total_paid)
      )
    }));
    const target=balances.find(b=>b.outstanding>0);
    const subscription=target||balances[balances.length-1];
    const total=balances.reduce((sum,b)=>sum+b.total,0);
    const received=balances.reduce((sum,b)=>sum+b.received,0);
    const outstanding=target?target.outstanding:0;
    const amount=Math.round(d.amount*100)/100;

    if(outstanding<=0)
      throw Object.assign(
        new Error('This membership is already fully paid'),
        {status:400}
      );

    if(amount>outstanding)
      throw Object.assign(
        new Error(
          `Amount cannot exceed the outstanding balance of ₹${outstanding.toFixed(2)}`
        ),
        {status:400}
      );

    // Prevent duplicate active links for this membership.
    const existing=await c.query(`
      SELECT po.id
      FROM payment_orders po
      JOIN payments p
        ON p.id=po.payment_id AND p.gym_id=po.gym_id
      WHERE po.gym_id=$1
        AND p.subscription_id=$2
        AND po.status IN ('created','pending')
        AND p.status='pending'
      LIMIT 1
    `,[gym(req),subscription.id]);

    if(existing.rowCount)
      throw Object.assign(
        new Error('A payment link is already pending for this membership. Wait until it is paid or expires before creating another.'),
        {status:409}
      );

    const paymentId=crypto.randomUUID();

    const resp=await fetch(
      'https://api.razorpay.com/v1/payment_links',
      {
        method:'POST',
        headers:{
          Authorization:`Basic ${Buffer.from(
            `${cfg.keyId}:${cfg.keySecret}`
          ).toString('base64')}`,
          'Content-Type':'application/json'
        },
        body:JSON.stringify({
          amount:Math.round(amount*100),
          currency:'INR',
          description:d.description||'Gym membership payment',
          customer:{
            name:member.rows[0].full_name,
            contact:member.rows[0].phone,
            email:member.rows[0].email||undefined
          },
          notify:{sms:false,email:false},
          reminder_enable:true,
          reference_id:paymentId,
          notes:{
            ironpulse_payment_id:paymentId,
            ironpulse_gym_id:gym(req)
          },
          expire_by:Math.floor(Date.now()/1000)+86400
        })
      }
    );

    const link=await resp.json();

    if(!resp.ok)
      throw Object.assign(
        new Error(link.error?.description||'Payment link creation failed'),
        {status:502}
      );

    const p=(await c.query(`
      INSERT INTO payments(
        id,gym_id,invoice_number,user_id,subscription_id,
        amount,total_amount,payment_method,status,paid_at,
        description,entry_type,recorded_by
      )
      VALUES(
        $8,$1,$2,$3,$4,$5,$5,'online','pending',NULL,
        $6,'payment',$7
      )
      RETURNING id
    `,[
      gym(req),
      invoiceNumber(),
      d.member_id,
      subscription.id,
      amount,
      d.description||'Online membership payment',
      req.user.id,
      paymentId
    ])).rows[0];

    await c.query(`
      INSERT INTO payment_orders(
        gym_id,payment_id,provider_order_id,amount_paise
      )
      VALUES($1,$2,$3,$4)
    `,[
      gym(req),p.id,link.id,Math.round(amount*100)
    ]);

    await c.query('COMMIT');

    let whatsappSent=false;

    try{
      const waModule=await query(`
        SELECT enabled
        FROM gym_modules
        WHERE gym_id=$1 AND module_key='whatsapp'
      `,[gym(req)]);

      const wa=waModule.rows[0]?.enabled
        ?await integration(gym(req),'whatsapp'):null;

      if(wa?.paymentLinkTemplate&&member.rows[0].whatsapp_opt_in){
        const messageId=await sendWhatsApp(
          gym(req),
          member.rows[0].phone,
          wa.paymentLinkTemplate,
          [
            member.rows[0].full_name,
            link.short_url,
            String(amount)
          ]
        );

        await logNotification(
                    gym(req),member.rows[0].phone,
          'payment_link',p.id,'sent',null,messageId
        );

        whatsappSent=true;
      }
    }catch(e){
      await logNotification(
        gym(req),member.rows[0].phone,
        'payment_link',p.id,'failed',e.message,null
      );
    }

    res.status(201).json({
      payment_id:p.id,
      short_url:link.short_url,
      amount,
      total_amount:total,
      total_paid:received,
      pending_amount:balances.reduce((sum,b)=>sum+b.outstanding,0),
      whatsapp_sent:whatsappSent
    });

  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    next(e);
  }finally{c.release();}
});

// Mark an existing pending payment as paid.
// A normal pending invoice simply flips to paid (it is the receipt).
// A pending *balance* row (left after a partial payment) is not a
// receipt, so settling it inserts a new paid receipt row and marks the
// balance settled; revenue only ever counts receipt rows.
r.patch('/payments/:id/mark-paid',...paymentAccess,staff,async(req,res,next)=>{
  const c=await pool.connect();

  try{
    const d=z.object({
      payment_method:z.enum([
        'cash','upi','bank_transfer','card','online'
      ]).default('cash')
    }).parse(req.body);

    await c.query('BEGIN');

    const p=await c.query(`
      SELECT *
      FROM payments
      WHERE id=$1 AND gym_id=$2
        AND status='pending'
        AND entry_type IN ('payment','balance')
      FOR UPDATE
    `,[req.params.id,gym(req)]);

    if(!p.rowCount)
      throw Object.assign(
        new Error('Pending payment not found'),
        {status:404}
      );

    const payment=p.rows[0];

    if(payment.subscription_id){
      const sub=await c.query(`
        SELECT id,total_amount
        FROM member_subscriptions
        WHERE id=$1 AND gym_id=$2
        FOR UPDATE
      `,[payment.subscription_id,gym(req)]);

      if(!sub.rowCount)
        throw Object.assign(new Error('Membership not found'),{status:404});

      const paid=await c.query(`
        SELECT COALESCE(SUM(total_amount),0) total_paid
        FROM payments
        WHERE gym_id=$1
          AND subscription_id=$2
          AND entry_type='payment'
          AND status='paid'
          AND id<>$3
      `,[gym(req),payment.subscription_id,payment.id]);

      const outstanding=Math.max(
        0,
        Number(sub.rows[0].total_amount)-
        Number(paid.rows[0].total_paid)
      );

      if(Number(payment.total_amount)>outstanding)
        throw Object.assign(
          new Error('This payment exceeds the remaining membership balance'),
          {status:400}
        );
    }

    // Duplicate-collection guard: cancel any live Razorpay link for this
    // invoice first, or reject so the member cannot pay twice. Runs after
    // balance validation so a rejected request leaves the link untouched.
    await cancelLivePaymentLinks(c,gym(req),payment.id);

    let receipt=null;
    if(payment.entry_type==='balance'){
      receipt=(await c.query(`
        INSERT INTO payments(
          gym_id,invoice_number,user_id,subscription_id,trial_visitor_id,
          amount,total_amount,payment_method,status,paid_at,
          description,entry_type,recorded_by
        )
        VALUES($1,$2,$3,$4,$5,$6,$6,$7,'paid',NOW(),$8,'payment',$9)
        RETURNING *
      `,[
        gym(req),
        invoiceNumber(),
        payment.user_id,
        payment.subscription_id,
        payment.trial_visitor_id,
        payment.total_amount,
        d.payment_method,
        `Balance payment against invoice ${payment.invoice_number}`,
        req.user.id
      ])).rows[0];
    }

    const updated=await c.query(`
      UPDATE payments
      SET status='paid',
          payment_method=$1,
          paid_at=NOW(),
          recorded_by=$2
      WHERE id=$3 AND gym_id=$4
      RETURNING *
    `,[
      d.payment_method,
      req.user.id,
      payment.id,
      gym(req)
    ]);

    await c.query(`
      UPDATE payment_orders
      SET status='cancelled'
      WHERE payment_id=$1 AND gym_id=$2
        AND status IN ('created','pending')
    `,[payment.id,gym(req)]);

    await c.query('COMMIT');
    res.json({payment:receipt||updated.rows[0],receipt,outstanding:updated.rows[0]});

  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    next(e);
  }finally{c.release();}
});

// Record a partial payment against an existing pending invoice/balance.
// Accounting: the amount received becomes a NEW paid receipt row
// (entry_type='payment', the only rows counted as revenue). The original
// invoice row becomes the remaining-balance row (entry_type='balance',
// reduced amount, 'pending' until settled, then 'paid' at zero) so it can
// never be double-counted as revenue. Original membership price is
// preserved on the subscription; no duplicate membership is created.
r.post('/payments/:id/partial',...paymentAccess,staff,async(req,res,next)=>{
  const c=await pool.connect();
  try{
    const d=z.object({
      amount:z.coerce.number().positive(),
      payment_method:z.enum(['cash','upi','bank_transfer','card','online'])
    }).parse(req.body);

    await c.query('BEGIN');

    // 1. Lock and retrieve the pending invoice scoped to the authenticated gym
    const q=await c.query(
      `SELECT * FROM payments
       WHERE id=$1 AND gym_id=$2 AND status='pending'
         AND entry_type IN ('payment','balance')
       FOR UPDATE`,
      [req.params.id,gym(req)]
    );

    if(!q.rowCount){
      await c.query('ROLLBACK');
      return res.status(404).json({message:'Pending payment not found'});
    }

    const invoice=q.rows[0];
    const invoiceOutstanding=Number(invoice.total_amount);

    if(d.amount>invoiceOutstanding){
      await c.query('ROLLBACK');
      return res.status(400).json({
        message:`Amount cannot exceed pending invoice balance of ₹${invoiceOutstanding.toFixed(2)}`
      });
    }

    // 2. If tied to a membership subscription, lock and verify against overall subscription balance
    if(invoice.subscription_id){
      const sub=await c.query(
        `SELECT id,total_amount FROM member_subscriptions
         WHERE id=$1 AND gym_id=$2
         FOR UPDATE`,
        [invoice.subscription_id,gym(req)]
      );

      if(!sub.rowCount){
        await c.query('ROLLBACK');
        return res.status(404).json({message:'Membership not found'});
      }

      const paid=await c.query(
        `SELECT COALESCE(SUM(total_amount),0) total_paid
         FROM payments
         WHERE gym_id=$1 AND subscription_id=$2 AND entry_type='payment' AND status='paid'`,
        [gym(req),invoice.subscription_id]
      );

      const maxRemaining=Math.max(0,Number(sub.rows[0].total_amount)-Number(paid.rows[0].total_paid));
      if(d.amount>maxRemaining){
        await c.query('ROLLBACK');
        return res.status(400).json({
          message:`Amount exceeds remaining membership balance of ₹${maxRemaining.toFixed(2)}`
        });
      }
    }

    // Duplicate-collection guard: cancel any live Razorpay link for this
    // invoice first, or reject so the member cannot pay twice. Runs after
    // amount validation so a rejected payment leaves the link untouched.
    await cancelLivePaymentLinks(c,gym(req),invoice.id);

    const remaining=Number((invoiceOutstanding-d.amount).toFixed(2));

    // 3. Insert immutable receipt for the actual received payment transaction
    const received=await c.query(
      `INSERT INTO payments(
        gym_id,invoice_number,user_id,subscription_id,trial_visitor_id,
        amount,total_amount,payment_method,status,paid_at,
        description,entry_type,recorded_by
      )
      VALUES($1,$2,$3,$4,$5,$6,$6,$7,'paid',NOW(),$8,'payment',$9)
      RETURNING *`,
      [
        gym(req),
        invoiceNumber(),
        invoice.user_id,
        invoice.subscription_id,
        invoice.trial_visitor_id,
        d.amount,
        d.payment_method,
        `Partial payment against invoice ${invoice.invoice_number}`,
        req.user.id
      ]
    );

    // 4. The original row becomes the remaining-balance row. It is
    // entry_type='balance' so it never counts as revenue, even once
    // settled at zero; receipts above are the only revenue rows.
    const updated=await c.query(
      `UPDATE payments
       SET amount=$1::numeric,
           total_amount=$1::numeric,
           entry_type='balance',
           status=CASE WHEN $1::numeric=0 THEN 'paid' ELSE 'pending' END,
           paid_at=CASE WHEN $1::numeric=0 THEN NOW() ELSE NULL END,
           recorded_by=CASE WHEN $1::numeric=0 THEN $4 ELSE recorded_by END
       WHERE id=$2 AND gym_id=$3 AND status='pending'
       RETURNING *`,
      [remaining,invoice.id,gym(req),req.user.id]
    );

    // 5. Any Razorpay order for this invoice was cancelled by the guard
    // above (or never existed); make sure none is left live.
    await c.query(
      `UPDATE payment_orders SET status='cancelled'
       WHERE payment_id=$1 AND gym_id=$2
         AND status IN ('created','pending')`,
      [invoice.id,gym(req)]
    );

    await c.query('COMMIT');

    res.status(201).json({
      message:remaining===0?'Payment completed successfully':'Partial payment recorded successfully',
      payment:received.rows[0],
      receipt:received.rows[0],
      outstanding:updated.rows[0],
      remaining_amount:remaining
    });
  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    next(e);
  }finally{
    c.release();
  }
});

// Razorpay webhook.
r.post('/payments/razorpay-webhook',async(req,res)=>{
  try{
    const g=req.query.gym;
    if(!g)return res.status(400).send('Missing gym');

    const cfg=await integration(g,'razorpay');
    if(!cfg)return res.status(404).send('Not configured');

    const sig=req.headers['x-razorpay-signature'];
    const expected=crypto.createHmac('sha256',cfg.webhookSecret)
      .update(req.rawBody||JSON.stringify(req.body))
      .digest('hex');

    if(!safeEqual(sig,expected))
      return res.status(400).send('Invalid signature');

    const ev=req.body;
    let providerOrderId=null;
    let paymentId=null;
    let paidAmountPaise=null;

    if(ev.event==='payment_link.paid'){
      const link=ev.payload?.payment_link?.entity;
      const payment=ev.payload?.payment?.entity;
      providerOrderId=link?.id||null;
      // Links we create carry our payment id in reference_id/notes.
      paymentId=link?.reference_id||
        link?.notes?.ironpulse_payment_id||
        payment?.notes?.ironpulse_payment_id||null;
      paidAmountPaise=payment?.amount??link?.amount_paid??null;
    }

    if(ev.event==='payment.captured'){
      const payment=ev.payload?.payment?.entity;
      // Stored provider_order_id is the payment-link id, so a captured
      // payment usually cannot match by order_id alone; our payment id
      // in notes (set at link creation) is the reliable match.
      providerOrderId=payment?.order_id||null;
      paymentId=payment?.notes?.ironpulse_payment_id||null;
      paidAmountPaise=payment?.amount??null;
    }

    if(providerOrderId||paymentId)
      await reconcilePayment(g,{providerOrderId,paymentId,paidAmountPaise});

    res.json({received:true});
  }catch(e){
    console.error('Razorpay webhook error:',e.message);
    res.status(500).json({message:'Webhook processing failed'});
  }
});
// Expenses and trial visitors.
r.get('/finance/expenses',auth,staff,async(req,res,next)=>{
  try{
    const q=await query(`
      SELECT *
      FROM expenses
      WHERE gym_id=$1
      ORDER BY expense_date DESC,created_at DESC
      LIMIT 500
    `,[gym(req)]);

    res.json({expenses:q.rows});
  }catch(e){next(e);}
});

r.post('/finance/expenses',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({
      category:z.string().min(2),
      description:z.string().min(2),
      amount:z.coerce.number().positive(),
      expense_date:z.string().optional(),
      status:z.enum(['paid','pending']).default('paid')
    }).parse(req.body);

    const q=await query(`
      INSERT INTO expenses(
        gym_id,category,description,amount,expense_date,status
      )
      VALUES($1,$2,$3,$4,COALESCE($5::date,CURRENT_DATE),$6)
      RETURNING *
    `,[
      gym(req),d.category,d.description,d.amount,
      d.expense_date||null,d.status
    ]);

    res.status(201).json({expense:q.rows[0]});
  }catch(e){next(e);}
});

r.get('/trials',auth,staff,async(req,res,next)=>{
  try{
    res.json({
      trials:(await query(`
        SELECT tv.*,mp.name plan_name
        FROM trial_visitors tv
        LEFT JOIN membership_plans mp
          ON mp.id=tv.interested_plan_id AND mp.gym_id=tv.gym_id
        WHERE tv.gym_id=$1
        ORDER BY tv.created_at DESC
      `,[gym(req)])).rows
    });
  }catch(e){next(e);}
});

r.patch('/trials/:id',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({whatsapp_opt_in:z.boolean()}).parse(req.body);

    const q=await query(`
      UPDATE trial_visitors
      SET whatsapp_opt_in=$1,
          whatsapp_opt_in_at=CASE
            WHEN $1 THEN COALESCE(whatsapp_opt_in_at,NOW())
            ELSE NULL
          END
      WHERE id=$2 AND gym_id=$3
      RETURNING id,whatsapp_opt_in
    `,[d.whatsapp_opt_in,req.params.id,gym(req)]);

    if(!q.rowCount)
      return res.status(404).json({message:'Trial visitor not found'});

    res.json({trial:q.rows[0]});
  }catch(e){next(e);}
});

r.post('/trials',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({
      full_name:z.string().min(2),
      plan_code:z.enum(['trial','monthly','annual']).optional().default('trial'),
      phone:z.string().min(7).refine(
        v=>phoneValue(v).length>=10,'Enter a valid phone number'
      ),
      email:z.string().email().optional().or(z.literal('')),
      duration_days:z.coerce.number().int().min(1).max(30).optional(),
      plan_id:z.string().uuid().optional(),
      notes:z.string().optional(),
      whatsapp_opt_in:z.boolean().default(false)
    }).parse(req.body);

    if(d.plan_id){
      const p=await query(`
        SELECT id
        FROM membership_plans
        WHERE id=$1 AND gym_id=$2 AND is_active=true
      `,[d.plan_id,gym(req)]);

      if(!p.rowCount)
        return res.status(404).json({message:'Membership plan not found'});
    }

    const trialDays=d.duration_days||Number(
      (await query(
        'SELECT settings FROM gym_settings WHERE gym_id=$1',
        [gym(req)]
      )).rows[0]?.settings?.trial_duration_days||3
    );

    const q=await query(`
      INSERT INTO trial_visitors(
        gym_id,full_name,phone,email,end_at,notes,
        interested_plan_id,whatsapp_opt_in,whatsapp_opt_in_at
      )
      VALUES(
        $1,$2,$3,$4,NOW()+($5 * INTERVAL '1 day'),
        $6,$7,$8,CASE WHEN $8 THEN NOW() ELSE NULL END
      )
      RETURNING *
    `,[
      gym(req),d.full_name,phoneValue(d.phone),
      d.email||null,trialDays,d.notes||null,
      d.plan_id||null,d.whatsapp_opt_in
    ]);

    res.status(201).json({trial:q.rows[0]});
  }catch(e){next(e);}
});

// Member QR attendance: request WhatsApp OTP.
r.post('/public/:slug/otp',async(req,res,next)=>{
  try{
    const d=z.object({
      plan_code:z.enum(['trial','monthly','annual']).optional().default('trial'),
      phone:z.string().min(7).refine(
        v=>phoneValue(v).length>=10,'Enter a valid phone number'
      )
    }).parse(req.body);

    const g=await query(
      "SELECT id FROM gyms WHERE slug=$1 AND status='active'",
      [req.params.slug]
    );

    if(!g.rowCount)
      return res.status(404).json({message:'Gym not found'});

    const att=await query(`
      SELECT enabled
      FROM gym_modules
      WHERE gym_id=$1 AND module_key='attendance'
    `,[g.rows[0].id]);

    if(!att.rows[0]?.enabled)
      return res.status(403).json({
        message:'Member attendance is disabled for this gym'
      });

    const m=await query(`
      SELECT id,status,full_name
      FROM users
      WHERE gym_id=$1 AND phone=$2 AND role='member'
    `,[g.rows[0].id,phoneValue(d.phone)]);

    if(!m.rowCount||m.rows[0].status!=='active')
      return res.status(404).json({
        message:'No active member found with this phone number'
      });

    const recent=await query(`
      SELECT COUNT(*)::int n
      FROM otp_challenges
      WHERE gym_id=$1 AND phone=$2
        AND created_at>NOW()-INTERVAL '15 minutes'
    `,[g.rows[0].id,phoneValue(d.phone)]);

    if(recent.rows[0].n>=3)
      return res.status(429).json({
        message:'Too many OTP requests. Please wait 15 minutes.'
      });

    const code=String(crypto.randomInt(100000,1000000));

    await query(`
      INSERT INTO otp_challenges(gym_id,phone,code_hash,expires_at)
      VALUES($1,$2,$3,NOW()+INTERVAL '5 minutes')
    `,[g.rows[0].id,phoneValue(d.phone),hash(code)]);

    const wm=await query(`
      SELECT enabled
      FROM gym_modules
      WHERE gym_id=$1 AND module_key='whatsapp'
    `,[g.rows[0].id]);

    const cfg=wm.rows[0]?.enabled
      ?await integration(g.rows[0].id,'whatsapp'):null;

    if(!cfg){
      if(env.nodeEnv==='production')
        return res.status(503).json({
          message:'Gym has not configured WhatsApp OTP delivery'
        });

      return res.json({
        message:'Development OTP generated. Use the code shown below.',
        development_otp:code
      });
    }

    try{
      await sendWhatsApp(
        g.rows[0].id,
        phoneValue(d.phone),
        cfg.otpTemplate,
        [code]
      );
    }catch(e){
      return res.status(502).json({
        message:`OTP could not be delivered: ${e.message}`
      });
    }

    res.json({message:'OTP sent to your WhatsApp'});
  }catch(e){next(e);}
});

// Verify OTP and mark attendance.
r.post('/public/:slug/verify-checkin',async(req,res,next)=>{
  const c=await pool.connect();

  try{
    const d=z.object({
      plan_code:z.enum(['trial','monthly','annual']).optional().default('trial'),
      phone:z.string().min(7).refine(
        v=>phoneValue(v).length>=10,'Enter a valid phone number'
      ),
      otp:z.string().length(6)
    }).parse(req.body);

    const g=await c.query(
      "SELECT id FROM gyms WHERE slug=$1 AND status='active'",
      [req.params.slug]
    );
        if(!g.rowCount)
      return res.status(404).json({message:'Gym not found'});

    const gymId=g.rows[0].id;

    const att=await c.query(`
      SELECT enabled
      FROM gym_modules
      WHERE gym_id=$1 AND module_key='attendance'
    `,[gymId]);

    if(!att.rows[0]?.enabled)
      return res.status(403).json({
        message:'Member attendance is disabled for this gym'
      });

    const m=await c.query(`
      SELECT id,status,full_name
      FROM users
      WHERE gym_id=$1 AND phone=$2 AND role='member'
    `,[gymId,phoneValue(d.phone)]);

    if(!m.rowCount||m.rows[0].status!=='active')
      return res.status(404).json({
        message:'Member not found or inactive'
      });

    const o=await c.query(`
      SELECT *
      FROM otp_challenges
      WHERE gym_id=$1 AND phone=$2
        AND consumed_at IS NULL
        AND expires_at>NOW()
      ORDER BY created_at DESC
      LIMIT 1
    `,[gymId,phoneValue(d.phone)]);

    if(!o.rowCount)
      return res.status(400).json({
        message:'OTP expired. Request a new code.'
      });

    if(o.rows[0].attempts>=5)
      return res.status(429).json({
        message:'Too many incorrect attempts. Request a new OTP.'
      });

    if(!safeEqual(o.rows[0].code_hash,hash(d.otp))){
      await c.query(
        'UPDATE otp_challenges SET attempts=attempts+1 WHERE id=$1',
        [o.rows[0].id]
      );
      return res.status(400).json({message:'Incorrect OTP'});
    }

    const used=await c.query(`
      UPDATE otp_challenges
      SET consumed_at=NOW()
      WHERE id=$1 AND consumed_at IS NULL
      RETURNING id
    `,[o.rows[0].id]);

    if(!used.rowCount)
      return res.status(409).json({
        message:'OTP already used. Request a new code.'
      });

    const active=await c.query(`
      SELECT id
      FROM member_subscriptions
      WHERE gym_id=$1 AND user_id=$2
        AND status='active' AND end_date>=CURRENT_DATE
      ORDER BY end_date DESC
      LIMIT 1
    `,[gymId,m.rows[0].id]);

    if(!active.rowCount)
      return res.status(403).json({
        message:'Membership expired. Please contact the gym owner.'
      });

    const duplicate=await c.query(`
      SELECT id
      FROM attendance_logs
      WHERE gym_id=$1 AND user_id=$2 AND attendance_date=CURRENT_DATE
    `,[gymId,m.rows[0].id]);

    if(duplicate.rowCount)
      return res.status(409).json({
        message:'Your attendance is already marked for today'
      });

    const a=await c.query(`
      INSERT INTO attendance_logs(gym_id,user_id,check_in_method)
      VALUES($1,$2,'qr_code')
      RETURNING check_in_time
    `,[gymId,m.rows[0].id]);

    res.json({
      message:'Attendance marked successfully',
      check_in_time:a.rows[0].check_in_time,
      member_name:m.rows[0].full_name
    });
  }catch(e){
    next(e);
  }finally{c.release();}
});

// Trainer and equipment CRUD.
r.get('/trainers',auth,staff,async(req,res,next)=>{
  try{
    res.json({
      trainers:(await query(`
        SELECT t.*,u.full_name,u.phone,u.email
        FROM trainers t
        JOIN users u ON u.id=t.user_id AND u.gym_id=t.gym_id
        WHERE t.gym_id=$1
      `,[gym(req)])).rows
    });
  }catch(e){next(e);}
});

r.post('/trainers',auth,staff,async(req,res,next)=>{
  const c=await pool.connect();

  try{
    const d=z.object({
      full_name:z.string().min(2),
      plan_code:z.enum(['trial','monthly','annual']).optional().default('trial'),
      phone:z.string().min(7).refine(
        v=>phoneValue(v).length>=10,'Enter a valid phone number'
      ),
      email:z.string().email(),
      specialty:z.string().min(2),
      experience_years:z.coerce.number().int().min(0).default(1),
      hourly_rate:z.coerce.number().nonnegative().default(0),
      certifications:z.array(z.string()).default([]),
      bio:z.string().optional()
    }).parse(req.body);

    await c.query('BEGIN');

    const u=(await c.query(`
      INSERT INTO users(
        gym_id,member_code,full_name,email,password_hash,phone,role,status
      )
      VALUES($1,$2,$3,$4,$5,$6,'trainer','active')
      RETURNING id
    `,[
      gym(req),memberCode('TR'),d.full_name,d.email,
      await bcrypt.hash(crypto.randomBytes(24).toString('hex'),10),
      phoneValue(d.phone)
    ])).rows[0];

    const t=(await c.query(`
      INSERT INTO trainers(
        gym_id,user_id,specialty,experience_years,
        hourly_rate,certifications,bio
      )
      VALUES($1,$2,$3,$4,$5,$6,$7)
      RETURNING *
    `,[
      gym(req),u.id,d.specialty,d.experience_years,
      d.hourly_rate,d.certifications,d.bio||null
    ])).rows[0];

    await c.query('COMMIT');

    res.status(201).json({
      trainer:{
        ...t,
        full_name:d.full_name,
        phone:phoneValue(d.phone)
      }
    });
  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    next(e);
  }finally{c.release();}
});

r.patch('/trainers/:id',auth,staff,async(req,res,next)=>{
  const c=await pool.connect();
  try{
    const d=z.object({
      full_name:z.string().min(2).optional(),
      phone:z.string().min(7).optional(),
      specialty:z.string().min(2).optional(),
      experience_years:z.coerce.number().int().min(0).optional(),
      hourly_rate:z.coerce.number().nonnegative().optional(),
      certifications:z.array(z.string()).optional(),
      bio:z.string().optional()
    }).parse(req.body);
    if(!Object.keys(d).length)return res.status(400).json({message:'No updates supplied'});
    await c.query('BEGIN');
    const t=await c.query(
      'SELECT id,user_id FROM trainers WHERE id=$1 AND gym_id=$2 FOR UPDATE',
      [req.params.id,gym(req)]
    );
    if(!t.rowCount)throw Object.assign(new Error('Trainer not found'),{status:404});
    const userFields={};
    if(d.full_name)userFields.full_name=d.full_name;
    if(d.phone)userFields.phone=phoneValue(d.phone);
    if(Object.keys(userFields).length){
      const keys=Object.keys(userFields);
      await c.query(
        `UPDATE users SET ${keys.map((k,i)=>`${k}=$${i+1}`).join(',')},updated_at=NOW()
         WHERE id=$${keys.length+1} AND gym_id=$${keys.length+2}`,
        [...keys.map(k=>userFields[k]),t.rows[0].user_id,gym(req)]
      );
    }
    const trainerFields={};
    for(const k of ['specialty','experience_years','hourly_rate','certifications','bio'])
      if(d[k]!==undefined)trainerFields[k]=d[k];
    let trainer=t.rows[0];
    if(Object.keys(trainerFields).length){
      const keys=Object.keys(trainerFields);
      trainer=(await c.query(
        `UPDATE trainers SET ${keys.map((k,i)=>`${k}=$${i+1}`).join(',')}
         WHERE id=$${keys.length+1} AND gym_id=$${keys.length+2} RETURNING *`,
        [...keys.map(k=>trainerFields[k]),req.params.id,gym(req)]
      )).rows[0];
    }
    await c.query('COMMIT');
    res.json({trainer});
  }catch(e){await c.query('ROLLBACK').catch(()=>{});next(e);}
  finally{c.release();}
});

r.get('/equipment',auth,staff,async(req,res,next)=>{
  try{
    res.json({
      equipment:(await query(
        'SELECT * FROM equipment WHERE gym_id=$1 ORDER BY name',
        [gym(req)]
      )).rows
    });
  }catch(e){next(e);}
});

r.post('/equipment',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({
      asset_code:z.string().min(2),
      name:z.string().min(2),
      category:z.string().min(2),
      brand:z.string().optional(),
      zone:z.string().default('Main Floor')
    }).parse(req.body);

    const q=await query(`
      INSERT INTO equipment(
        gym_id,asset_code,name,category,brand,zone
      )
      VALUES($1,$2,$3,$4,$5,$6)
      RETURNING *
    `,[
      gym(req),d.asset_code,d.name,d.category,
      d.brand||null,d.zone
    ]);

    res.status(201).json({equipment:q.rows[0]});
  }catch(e){next(e);}
});

r.patch('/equipment/:id',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({
      status:z.enum([
        'operational','maintenance_needed','out_of_order'
      ]).optional(),
      notes:z.string().optional(),
      next_maintenance_date:z.string().optional()
    }).parse(req.body);

    const q=await query(`
      UPDATE equipment
      SET status=COALESCE($1,status),
          notes=COALESCE($2,notes),
          next_maintenance_date=COALESCE($3::date,next_maintenance_date)
      WHERE id=$4 AND gym_id=$5
      RETURNING *
    `,[
      d.status,d.notes,d.next_maintenance_date||null,
      req.params.id,gym(req)
    ]);

    if(!q.rowCount)
      return res.status(404).json({message:'Equipment not found'});

    res.json({equipment:q.rows[0]});
  }catch(e){next(e);}
});

// Classes and bookings.
r.get('/classes',auth,async(req,res,next)=>{
  try{
    const q=await query(`
      SELECT
        c.*,t.id trainer_profile_id,u.full_name trainer_name,
        (
          SELECT COUNT(*)::int
          FROM class_bookings b
          WHERE b.gym_id=c.gym_id
            AND b.class_id=c.id
            AND b.status='confirmed'
            AND b.booking_date=CURRENT_DATE
        ) booked_count
      FROM fitness_classes c
      LEFT JOIN trainers t
        ON t.id=c.trainer_id AND t.gym_id=c.gym_id
      LEFT JOIN users u
        ON u.id=t.user_id AND u.gym_id=t.gym_id
      WHERE c.gym_id=$1
      ORDER BY c.day_of_week,c.start_time
    `,[gym(req)]);

    res.json({classes:q.rows});
  }catch(e){next(e);}
});

r.post('/classes',auth,staff,async(req,res,next)=>{
  try{
    const d=z.object({
      title:z.string().min(2),
      description:z.string().optional(),
      category:z.string().default('Strength'),
      trainer_id:z.string().uuid().optional().or(z.literal('')),
      room:z.string().default('Main Floor'),
      day_of_week:z.enum([
        'Monday','Tuesday','Wednesday','Thursday',
        'Friday','Saturday','Sunday'
      ]),
      start_time:z.string(),
      end_time:z.string(),
      capacity:z.coerce.number().int().positive().default(20),
      difficulty_level:z.enum([
        'Beginner','Intermediate','Advanced','All Levels'
      ]).default('All Levels')
    }).parse(req.body);

    if(d.trainer_id){
      const t=await query(
        'SELECT id FROM trainers WHERE id=$1 AND gym_id=$2',
        [d.trainer_id,gym(req)]
      );
      if(!t.rowCount)
        return res.status(404).json({message:'Trainer not found'});
    }

    const q=await query(`
      INSERT INTO fitness_classes(
        gym_id,title,description,category,trainer_id,room,
        day_of_week,start_time,end_time,capacity,difficulty_level
      )
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      RETURNING *
    `,[
      gym(req),d.title,d.description||null,d.category,
      d.trainer_id||null,d.room,d.day_of_week,
      d.start_time,d.end_time,d.capacity,d.difficulty_level
    ]);

    res.status(201).json({class:q.rows[0]});
  }catch(e){next(e);}
});

r.get('/classes/my-bookings',auth,async(req,res,next)=>{
  try{
    res.json({bookings:[]});
  }catch(e){next(e);}
});

r.post('/classes/:id/book',auth,async(req,res,next)=>{
  try{
    if(req.user.role!=='member')
      return res.status(403).json({message:'Member account required'});

    const c=await query(`
      SELECT *
      FROM fitness_classes
      WHERE id=$1 AND gym_id=$2 AND status='scheduled'
    `,[req.params.id,gym(req)]);

    if(!c.rowCount)
      return res.status(404).json({message:'Class not found'});

    const n=await query(`
      SELECT COUNT(*)::int n
      FROM class_bookings
      WHERE gym_id=$1 AND class_id=$2
        AND booking_date=CURRENT_DATE AND status='confirmed'
    `,[gym(req),req.params.id]);

    const status=n.rows[0].n>=c.rows[0].capacity
      ?'waitlisted':'confirmed';

    const b=await query(`
      INSERT INTO class_bookings(gym_id,class_id,user_id,status)
      VALUES($1,$2,$3,$4)
      ON CONFLICT(class_id,user_id,booking_date)
      DO UPDATE SET status=EXCLUDED.status
      RETURNING *
    `,[gym(req),req.params.id,req.user.id,status]);

    res.status(201).json({booking:b.rows[0]});
  }catch(e){next(e);}
});

r.delete('/classes/:id/book',auth,async(req,res,next)=>{
  try{
    const q=await query(`
      UPDATE class_bookings
      SET status='cancelled'
      WHERE gym_id=$1 AND class_id=$2
        AND user_id=$3 AND booking_date=CURRENT_DATE
      RETURNING *
    `,[gym(req),req.params.id,req.user.id]);

    res.json({cancelled:!!q.rowCount});
  }catch(e){next(e);}
});

export default r;
