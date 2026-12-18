import React, { useEffect, useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard, Users, CreditCard, Calendar, Award, ClipboardCheck,
  Receipt, Wrench, Settings, Wallet, UserRoundSearch, LogOut, Menu, X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../api/client';
import { Brand } from './Brand';

// NOTE: this file was previously minified to 2 lines; it was reformatted
// (behavior unchanged) to swap the lucide Activity icon for the Brand mark.
export default function Layout() {
  const { user, logout, isStaffOrAdmin } = useAuth();
  const nav = useNavigate();
  const [mobile, setMobile] = useState(false);
  const [mods, setMods] = useState(null);

  useEffect(() => {
    api.getModules()
      .then((x) => setMods(Object.fromEntries(x.modules.map((m) => [m.module_key, m.enabled]))))
      .catch(() => setMods({}));
  }, []);

  const items = [
    ['/dashboard', 'Dashboard', LayoutDashboard, true],
    ['/members', 'Members', Users, isStaffOrAdmin, 'members'],
    ['/attendance', 'Attendance', ClipboardCheck, isStaffOrAdmin, 'attendance'],
    ['/plans', 'Membership plans', CreditCard, true, 'memberships'],
    ['/classes', 'Classes', Calendar, true, 'classes'],
    ['/trainers', 'Trainers', Award, true, 'trainers'],
    ['/payments', 'Payments', Receipt, true, 'payments'],
    ['/equipment', 'Equipment', Wrench, isStaffOrAdmin, 'equipment'],
    ['/trials', 'Trial visitors', UserRoundSearch, isStaffOrAdmin, 'trials'],
    ['/finance', 'Income & expenses', Wallet, isStaffOrAdmin, 'finance'],
    ['/settings', 'Settings', Settings, user?.role === 'admin'],
  ].filter((x) => x[3] && (!x[4] || mods === null || mods[x[4]]));

  function signout() {
    logout();
    nav('/login');
  }

  function navLinks() {
    return items.map(([to, label, Icon]) => (
      <NavLink
        key={to}
        to={to}
        onClick={() => setMobile(false)}
        className={({ isActive }) =>
          `flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium ${
            isActive
              ? 'bg-emerald-50 text-emerald-800'
              : 'text-slate-600 hover:bg-slate-50 hover:text-emerald-700'
          }`
        }
      >
        <Icon size={17} />
        {label}
      </NavLink>
    ));
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r border-slate-200 bg-white lg:flex">
        <div className="flex h-16 items-center border-b px-6">
          <Brand />
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-3">{navLinks()}</div>
        <div className="border-t p-4">
          <p className="truncate text-sm font-semibold">{user?.gym_name || user?.full_name}</p>
          <p className="truncate text-xs text-slate-500">
            {user?.full_name} · {user?.email}
          </p>
          <button onClick={signout} className="btn-secondary mt-3 w-full">
            <LogOut size={15} />
            Sign out
          </button>
        </div>
      </aside>
      <div className="lg:pl-64">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between border-b bg-white px-4 lg:hidden">
          <Brand size={24} textClassName="text-base font-bold tracking-tight" />
          <button className="btn-secondary !p-2" onClick={() => setMobile(!mobile)} aria-label="Toggle menu">
            {mobile ? <X /> : <Menu />}
          </button>
        </header>
        {mobile && (
          <div className="space-y-1 border-b bg-white p-3 lg:hidden">
            {navLinks()}
            <button onClick={signout} className="btn-secondary mt-2 w-full">
              <LogOut size={15} />
              Sign out
            </button>
          </div>
        )}
        <main className="mx-auto w-full max-w-7xl p-4 sm:p-6 lg:p-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
