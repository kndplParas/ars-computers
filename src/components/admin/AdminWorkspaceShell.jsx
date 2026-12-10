import { Outlet } from 'react-router-dom'
import { AdminAuthProvider } from '../../context/AdminAuthProvider'
import { AdminDataProvider } from '../../context/AdminDataProvider'

export default function AdminWorkspaceShell() {
  return (
    <AdminAuthProvider>
      <AdminDataProvider>
        <Outlet />
      </AdminDataProvider>
    </AdminAuthProvider>
  )
}
