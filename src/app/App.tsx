import type { ReactElement } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import { useAuth } from '../lib/auth'
import { isConfigured } from '../lib/supabase'
import { Spinner, Card, PageHeader } from '../components/ui'
import { Shell } from './Shell'
import { ALL_NAV } from './nav'
import { Login } from './Login'
import { Dashboard } from '../modules/dashboard/Dashboard'
import { InventoryPage } from '../modules/inventory/InventoryPage'
import { ItemsPage } from '../modules/items/ItemsPage'
import { SuppliersPage } from '../modules/suppliers/SuppliersPage'
import { CustomersPage } from '../modules/customers/CustomersPage'
import { SettingsPage } from '../modules/settings/SettingsPage'
import { AboutPage } from '../modules/about/AboutPage'
import { ShopPage } from '../modules/shop/ShopPage'
import { PosPage } from '../modules/pos/PosPage'
import { SalesOrdersPage } from '../modules/sales-orders/SalesOrdersPage'
import { MovesPage } from '../modules/moves/MovesPage'
import { LabelsPage } from '../modules/labels/LabelsPage'
import { MrpPage } from '../modules/mrp/MrpPage'
import { PurchasingPage } from '../modules/purchasing/PurchasingPage'
import { ReplenishmentPage } from '../modules/replenishment/ReplenishmentPage'
import { ProductionPage } from '../modules/production/ProductionPage'
import { ReturnsPage } from '../modules/returns/ReturnsPage'
import { FinancialsPage } from '../modules/financials/FinancialsPage'
import { ReportsPage } from '../modules/reports/ReportsPage'
import { RipplePage } from '../modules/ripple/RipplePage'

function NotConfigured() {
  return (
    <div className="mx-auto max-w-xl p-8">
      <PageHeader title="Connect a Supabase project" />
      <Card>
        <p>This build has no database settings. Copy <code>.env.example</code> to <code>.env.local</code>, fill in
          the Supabase URL and publishable key, and restart <code>npm run dev</code>. See the README.</p>
      </Card>
    </div>
  )
}

export function App() {
  const { session, profile, loading } = useAuth()
  if (!isConfigured) return <NotConfigured />
  if (loading) return <Spinner label="Signing in…" />
  if (!session) return <Login />
  if (!profile) return <div className="p-8"><Card>This login has no ERP profile yet. Ask the manager to add one.</Card></div>
  if (profile.role === 'customer') return <ShopPage />
  // A page opens only for the roles its menu item lists; typing the address sends anyone else to the Dashboard.
  const g = (path: string, page: ReactElement) =>
    (ALL_NAV.find((n) => n.path === path)?.roles.includes(profile.role) ?? true) ? page : <Navigate to="/" replace />

  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<Dashboard />} />
        <Route path="pos" element={g('/pos', <PosPage />)} />
        <Route path="sales-orders" element={g('/sales-orders', <SalesOrdersPage />)} />
        <Route path="inventory" element={g('/inventory', <InventoryPage />)} />
        <Route path="moves" element={g('/moves', <MovesPage />)} />
        <Route path="labels" element={g('/labels', <LabelsPage />)} />
        <Route path="mrp" element={g('/mrp', <MrpPage />)} />
        <Route path="purchasing" element={g('/purchasing', <PurchasingPage />)} />
        <Route path="replenishment" element={g('/replenishment', <ReplenishmentPage />)} />
        <Route path="production" element={g('/production', <ProductionPage />)} />
        <Route path="returns" element={g('/returns', <ReturnsPage />)} />
        <Route path="financials" element={g('/financials', <FinancialsPage />)} />
        <Route path="reports" element={g('/reports', <ReportsPage />)} />
        <Route path="ripple" element={g('/ripple', <RipplePage />)} />
        <Route path="items" element={g('/items', <ItemsPage />)} />
        <Route path="suppliers" element={g('/suppliers', <SuppliersPage />)} />
        <Route path="customers" element={g('/customers', <CustomersPage />)} />
        <Route path="settings" element={g('/settings', <SettingsPage />)} />
        <Route path="about" element={g('/about', <AboutPage />)} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
