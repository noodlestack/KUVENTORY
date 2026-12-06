import { Navigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { LoginForm } from '../components/LoginForm';

export function LoginPage() {
  const { session, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="text-sm text-muted-foreground">Loading</div>
      </div>
    );
  }

  // Redirect to inventory if already logged in
  if (session) {
    return <Navigate to="/inventory" replace />;
  }

  return (
    <div className="flex min-h-screen bg-background">
      {/* Left Branding Panel (Hidden on mobile) */}
      <div className="hidden lg:flex lg:w-1/2 flex-col justify-center items-center bg-[#1f1a17] text-[#f1ede6] p-12 relative overflow-hidden">
        
        <div className="relative z-10 flex flex-col items-center gap-6">
          <img src="/pics/logo-transparent.png" alt="KUVENTORY Logo" className="h-48 w-auto object-contain" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
          <div className="text-center">
            <h1 className="text-3xl font-semibold tracking-tight text-[#f1ede6]">Kuventory</h1>
            <p className="text-base text-[#aba298] mt-2 font-normal">Restaurant Inventory & Cost Control</p>
          </div>
        </div>

        <div className="absolute bottom-8 text-xs text-[#8d847b]">
          &copy; {new Date().getFullYear()} Kuventory
        </div>
      </div>

      {/* Right Login Panel */}
      <div className="flex-1 flex flex-col items-center justify-center px-4 sm:px-6 lg:px-8 bg-background relative z-10">
        {/* Mobile Logo */}
        <div className="lg:hidden mb-8 flex flex-col items-center gap-2">
          <img src="/pics/logo-icon.png" alt="Logo" className="h-16 w-auto" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
          <span className="font-semibold text-2xl text-foreground tracking-tight">Kuventory</span>
        </div>
        
        <div className="w-full max-w-md bg-card p-8 rounded-xl shadow-sm border border-border">
          <LoginForm />
        </div>
      </div>
    </div>
  );
}
