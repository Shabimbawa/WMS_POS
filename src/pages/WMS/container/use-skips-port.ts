import { useLocation } from "react-router-dom";

/** International containers skip At port; only national ones go through it. */
export const useSkipsPort = () => !useLocation().pathname.startsWith("/national");
