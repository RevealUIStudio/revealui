import { PRODUCT_BLOG_HOPS, studioBlogPostHref } from '@revealui/contracts/nav-docs-boundary';
import { Routes, useParams, useRouter } from '@revealui/router';
import { useRef } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { MOVED_TITLE, NOT_FOUND_TITLE, NOTICE_ROUTE_META, ROUTE_META } from './content/route-meta';
import { SITE } from './content/site';
import { RootLayout } from './layouts/RootLayout';
import { useRouteMetaTitle } from './lib/use-route-meta-title';
import { ClaimsPage } from './routes/ClaimsPage';
import { ContactPage } from './routes/ContactPage';
import { CookiesPage } from './routes/CookiesPage';
import { HomePage } from './routes/HomePage';
import { MovedPage } from './routes/MovedPage';
import { NotFoundPage } from './routes/NotFoundPage';
import { PricingPage } from './routes/PricingPage';
import { PrivacyPage } from './routes/PrivacyPage';
import { ProductsPage } from './routes/ProductsPage';
import { RefundPolicyPage } from './routes/RefundPolicyPage';
import { SecurityPage } from './routes/SecurityPage';
import { SlaPage } from './routes/SlaPage';
import { StatusPage } from './routes/StatusPage';
import { SupportPage } from './routes/SupportPage';
import { TemplatesPage } from './routes/TemplatesPage';
import { TermsPage } from './routes/TermsPage';

const DOCS = SITE.urls.docs;

function moved(to: string) {
  return function MovedRoute() {
    return <MovedPage to={to} />;
  };
}

const MovedPhilosophy = moved(PRODUCT_BLOG_HOPS.philosophy);
const MovedLocalAi = moved(`${DOCS}/local-first`);
const MovedServices = moved('/pricing');
const MovedUpgrade = moved('https://admin.revealui.com/signup?plan=pro');
const MovedHowItWorks = moved(`${DOCS}/build-your-business`);
const MovedManaged = moved(`${DOCS}/roadmap`);
const MovedBlog = moved(PRODUCT_BLOG_HOPS.index);
const MovedFairSource = moved(`${DOCS}/fair-source`);
const MovedRoadmap = moved(`${DOCS}/roadmap`);
const MovedSla = moved('/support-terms');
function MovedHipaa() {
  return <MovedPage to="/security" notice={NOTICE_ROUTE_META['/legal/hipaa'].description} />;
}
function MovedSubprocessors() {
  return <MovedPage to="/privacy" notice={NOTICE_ROUTE_META['/legal/subprocessors'].description} />;
}

function MovedBlogPost() {
  const { slug } = useParams<{ slug?: string }>();
  const to = slug ? studioBlogPostHref(slug) : PRODUCT_BLOG_HOPS.index;
  return <MovedPage to={to} />;
}

export function App() {
  const router = useRouter();
  const registered = useRef(false);

  // Register routes synchronously during the first render so <Routes /> can
  // match on the initial paint, avoiding a 404 flash. The /*notfound wildcard
  // MUST be registered last so it only matches when no specific route does.
  if (!registered.current && router.getRoutes().length === 0) {
    router.registerRoutes([
      { path: '/', component: HomePage, meta: { title: 'RevealUI' } },
      {
        path: '/products',
        component: ProductsPage,
        meta: ROUTE_META['/products'],
      },
      {
        path: '/philosophy',
        component: MovedPhilosophy,
        meta: { title: MOVED_TITLE },
      },
      {
        path: '/local-ai',
        component: MovedLocalAi,
        meta: { title: MOVED_TITLE },
      },
      {
        path: '/pricing',
        component: PricingPage,
        meta: ROUTE_META['/pricing'],
      },
      {
        path: '/upgrade',
        component: MovedUpgrade,
        meta: { title: 'Upgrade | RevealUI' },
      },
      {
        path: '/services',
        component: MovedServices,
        meta: { title: MOVED_TITLE },
      },
      {
        path: '/for-operators',
        component: MovedServices,
        meta: { title: MOVED_TITLE },
      },
      { path: '/blog', component: MovedBlog, meta: { title: MOVED_TITLE } },
      { path: '/blog/:slug', component: MovedBlogPost, meta: { title: MOVED_TITLE } },
      {
        path: '/contact',
        component: ContactPage,
        meta: ROUTE_META['/contact'],
      },
      {
        path: '/fair-source',
        component: MovedFairSource,
        meta: { title: MOVED_TITLE },
      },
      {
        path: '/for-operators/how-it-works',
        component: MovedHowItWorks,
        meta: { title: MOVED_TITLE },
      },
      {
        path: '/for-operators/managed',
        component: MovedManaged,
        meta: { title: MOVED_TITLE },
      },
      { path: '/roadmap', component: MovedRoadmap, meta: { title: MOVED_TITLE } },
      {
        path: '/claims',
        component: ClaimsPage,
        meta: ROUTE_META['/claims'],
      },
      {
        path: '/privacy',
        component: PrivacyPage,
        meta: ROUTE_META['/privacy'],
      },
      {
        path: '/cookies',
        component: CookiesPage,
        meta: ROUTE_META['/cookies'],
      },
      {
        path: '/legal/hipaa',
        component: MovedHipaa,
        meta: { title: MOVED_TITLE },
      },
      {
        path: '/terms',
        component: TermsPage,
        meta: ROUTE_META['/terms'],
      },
      {
        path: '/security',
        component: SecurityPage,
        meta: ROUTE_META['/security'],
      },
      {
        path: '/support',
        component: SupportPage,
        meta: ROUTE_META['/support'],
      },
      {
        path: '/support-terms',
        component: SlaPage,
        meta: ROUTE_META['/support-terms'],
      },
      { path: '/sla', component: MovedSla, meta: { title: MOVED_TITLE } },
      {
        path: '/refund-policy',
        component: RefundPolicyPage,
        meta: ROUTE_META['/refund-policy'],
      },
      {
        path: '/status',
        component: StatusPage,
        meta: ROUTE_META['/status'],
      },
      {
        path: '/templates',
        component: TemplatesPage,
        meta: ROUTE_META['/templates'],
      },
      {
        path: '/legal/subprocessors',
        component: MovedSubprocessors,
        meta: { title: MOVED_TITLE },
      },
      { path: '/*notfound', component: NotFoundPage, meta: { title: NOT_FOUND_TITLE } },
    ]);
    registered.current = true;
  }

  // After registerRoutes so the first match sees /templates (and other paths).
  useRouteMetaTitle();

  return (
    <ErrorBoundary>
      <RootLayout>
        <Routes />
      </RootLayout>
    </ErrorBoundary>
  );
}
