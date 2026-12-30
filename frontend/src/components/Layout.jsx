import React, { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  LayoutDashboard, Users, CreditCard, Award,
  Receipt, Settings, Wallet, UserRoundSearch, Menu, X, MessageCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../api/client';
import { Brand, BrandLoader } from './Brand';
import SubscriptionSection from './SubscriptionSection';

// NOTE: this file was previously minified to 2 lines; it was reformatted
// (behavior unchanged) to swap the lucide Activity icon for the Brand mark.
export default function Layout() {
  const { user, isStaffOrAdmin } = useAuth();
  const location = useLocation();
  const [mobile, setMobile] = useState(false);
  const [mods, setMods] = useState(null);
  const [sub, setSub] = useState(undefined);

  useEffect(() => {
    const loadSub = () => api.getSubscription().then((d) => setSub(d.subscription)).catch(() => setSub(null));
    loadSub();
    window.addEventListener('focus', loadSub);
    return () => window.removeEventListener('focus', loadSub);
  }, [location.pathname]);
  useEffect(() => {
    api.getModules()
      .then((x) => setMods(Object.fromEntries(x.modules.map((m) => [m.module_key, m.enabled]))))
      .catch(() => setMods({}));
  }, []);

  const items = [
    ['/dashboard', 'Dashboard', LayoutDashboard, true],
    ['/members', 'Members', Users, isStaffOrAdmin, 'members'],
    ['/plans', 'Membership plans', CreditCard, true, 'memberships'],
    ['/trainers', 'Trainers', Award, true, 'trainers'],
    ['/payments', 'Payments', Receipt, true, 'payments'],
    ['/trials', 'Trial visitors', UserRoundSearch, isStaffOrAdmin, 'trials'],
    ['/finance', 'Income & expenses', Wallet, isStaffOrAdmin, 'finance'],
    ['/whatsapp', 'WhatsApp Messages', MessageCircle, true],
    ['/settings', 'Settings', Settings, true],
  ].filter((x) => x[3] && (!x[4] || mods === null || mods[x[4]]));

  function navLinks() {
    return items.map(([to, label, Icon]) => (
      <NavLink
        key={to}
        to={to}
        onClick={() => setMobile(false)}
        className={({ isActive }) =>
          `relative flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-all duration-200 ${
            isActive
              ? 'bg-emerald-50 font-semibold text-emerald-800 before:absolute before:left-0 before:top-1/2 before:h-5 before:w-[3px] before:-translate-y-1/2 before:rounded-full before:bg-emerald-600'
              : 'font-medium text-slate-600 hover:bg-slate-50 hover:text-emerald-800'
          }`
        }
      >
        <Icon size={17} />
        {label}
      </NavLink>
    ));
  }

  return (
    <div className="min-h-screen text-slate-900">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r border-slate-200 bg-white lg:flex">
        <div className="flex h-16 items-center border-b px-6">
          {user?.gym_name ? (
            <p className="truncate text-lg font-bold tracking-tight" title={user.gym_name}>{user.gym_name}</p>
          ) : (
            <Brand />
          )}
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-3">{navLinks()}</div>
      </aside>
      <div className="lg:pl-64">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between border-b bg-white px-4 lg:hidden">
          {user?.gym_name ? (
            <p className="min-w-0 truncate text-base font-bold tracking-tight">{user.gym_name}</p>
          ) : (
            <Brand size={24} textClassName="text-base font-bold tracking-tight" />
          )}
          <button className="btn-secondary !p-2" onClick={() => setMobile(!mobile)} aria-label="Toggle menu">
            {mobile ? <X /> : <Menu />}
          </button>
        </header>
        {mobile && (
          <div className="space-y-1 border-b bg-white p-3 lg:hidden">
            {navLinks()}
          </div>
        )}
        <main className="mx-auto w-full max-w-7xl p-4 sm:p-6 lg:p-8">
          {sub && sub.status === 'trialing' && (
            <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              Free trial: <strong>{sub.trial_days_left} day{sub.trial_days_left === 1 ? '' : 's'} left</strong>.
              Upgrade in Settings to keep access after it ends.
            </div>
          )}
          {sub && !sub.entitled && location.pathname !== '/settings' && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
              <span><strong>Start Your Free Trial Today!</strong> Browse IronPulse freely — activate trial or subscription to register members and use features.</span>
              <a href="/settings" className="btn-primary">Start Free Trial / Buy Subscription</a>
            </div>
          )}
          <div key={location.pathname} className="page-enter"><Outlet /></div>
        </main>
      </div>
    </div>
  );
}
