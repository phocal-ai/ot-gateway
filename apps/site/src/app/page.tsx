/**
 * `/` of this project: the landing page is ot-gateway.com's, in its own repository. On Vercel, vercel.json redirects
 * `/` there before this page is reached; in a local build it leads to the docs.
 */
import { redirect } from "next/navigation"

const Home = () => redirect("/docs")

export default Home
