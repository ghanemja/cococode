# Sources for the built-in CAD skills

The skills are original summaries. No text is copied from the works below. Numbers come from the standards, through public transcriptions and manufacturer catalogues, and were cross-checked where the standard itself is paywalled. Each skill names the sources for its tables. When a value matters for production, check it against the current edition of the standard or the supplier's datasheet.

## Books

- Shah, J. J. & Mäntylä, M. *Parametric and Feature-Based CAD/CAM*. Wiley, 1995. ISBN 0-471-00214-3.
- Mortenson, M. E. *Geometric Modeling*, 3rd ed. Industrial Press, 2006. ISBN 978-0-8311-3298-9.
- Piegl, L. & Tiller, W. *The NURBS Book*, 2nd ed. Springer, 1997. doi:10.1007/978-3-642-59223-2.
- Farin, G. *Curves and Surfaces for CAGD: A Practical Guide*, 5th ed. Morgan Kaufmann, 2002.
- Hartley, R. & Zisserman, A. *Multiple View Geometry in Computer Vision*, 2nd ed. Cambridge University Press, 2004. doi:10.1017/CBO9780511811685.
- Budynas, R. G. & Nisbett, J. K. *Shigley's Mechanical Engineering Design*, 11th ed. McGraw-Hill, 2020.
- Oberg, E. et al. *Machinery's Handbook*, 31st ed. (2020) / 32nd ed. (2024). Industrial Press.
- Ericson, C. *Real-Time Collision Detection*. Morgan Kaufmann, 2005. (Closest point on a triangle, used by MeshAnalyze.)

## Papers

- Várady, T., Martin, R. R. & Cox, J. "Reverse engineering of geometric models — an introduction." *Computer-Aided Design* 29(4):255–268, 1997. doi:10.1016/S0010-4485(96)00054-1.
- Schnabel, R., Wahl, R. & Klein, R. "Efficient RANSAC for point-cloud shape detection." *Computer Graphics Forum* 26(2):214–226, 2007. doi:10.1111/j.1467-8659.2007.01016.x.
- Besl, P. J. & McKay, N. D. "A method for registration of 3-D shapes." *IEEE TPAMI* 14(2):239–256, 1992. doi:10.1109/34.121791.
- Horn, B. K. P. "Closed-form solution of absolute orientation using unit quaternions." *JOSA A* 4(4):629–642, 1987. doi:10.1364/JOSAA.4.000629.
- Kazhdan, M., Bolitho, M. & Hoppe, H. "Poisson surface reconstruction." *Eurographics SGP*, 61–70, 2006. doi:10.2312/SGP/SGP06/061-070.
- Kazhdan, M. & Hoppe, H. "Screened Poisson surface reconstruction." *ACM TOG* 32(3):29, 2013. doi:10.1145/2487228.2487237.
- Lorensen, W. E. & Cline, H. E. "Marching cubes." *SIGGRAPH* 21(4):163–169, 1987. doi:10.1145/37402.37422.
- Garland, M. & Heckbert, P. S. "Surface simplification using quadric error metrics." *SIGGRAPH '97*, 209–216. doi:10.1145/258734.258849.
- Sharma, G. et al. "ParSeNet: A parametric surface fitting network for 3D point clouds." *ECCV 2020*. doi:10.1007/978-3-030-58571-6_16.
- Guo, H. et al. "ComplexGen: CAD reconstruction by B-rep chain complex generation." *ACM TOG* 41(4):129, 2022. doi:10.1145/3528223.3530078.
- Liu, Y., Obukhov, A., Wegner, J. D. & Schindler, K. "Point2CAD: Reverse engineering CAD models from 3D point clouds." *CVPR 2024*. doi:10.1109/CVPR52733.2024.00361.

## Standards

- ISO 273 (clearance holes), ISO 261 / ISO 724 (metric threads), ISO 68-1 (thread profile), ISO 4762 (socket head cap screws), ISO 4032 (hex nuts), ISO 10642 (countersunk socket screws).
- ISO 286-1/-2 (limits and fits), ISO 2768-1 (general tolerances; revised 2026), ISO 1101 (geometrical tolerancing), ASME Y14.5-2018 (dimensioning and tolerancing).
- ISO 128 and ISO 5456-2 (technical drawings, projection methods), ISO/IEC 7810 (ID-1 card size), ISO 15 (rolling bearing boundary dimensions), ISO 53 / ISO 54 (gears).

## Manufacturer and fabricator design guides

- Hubs: "How to design parts for FDM 3D printing"; "How to design parts for CNC machining".
- Xometry: FDM and sheet-metal design guides.
- Formlabs: Form 3 design specifications; Fuse series SLS design guide.
- Protolabs: sheet metal design guidelines.
- SKF: deep groove ball bearing catalogue.
- Covestro (formerly Bayer MaterialScience): snap-fit joints for plastics, design guide.
- *The Fabricator* (S. Benson): articles on the K-factor.

## Simulation (simulate-and-optimize)

- R. G. Budynas, J. K. Nisbett: *Shigley's Mechanical Engineering Design* (beam theory, stress concentration, safety factors).
- W. D. Pilkey: *Peterson's Stress Concentration Factors*.
- E. L. Wilson, R. L. Taylor et al.: incompatible displacement modes for hexahedral elements (1973).
- O. C. Zienkiewicz, R. L. Taylor: *The Finite Element Method*.
- Validation results: docs/fea-validation.md.

## Assemblies and tolerances (assemblies, tolerance-stackup)

- G. Boothroyd, P. Dewhurst, W. Knight: *Product Design for Manufacture and Assembly*.
- E. T. Fortini: *Dimensioning for Interchangeable Manufacture*.
- P. J. Drake (ed.): *Dimensioning and Tolerancing Handbook*.
- C. M. Creveling: *Tolerance Design*.
- ISO 286-1/-2:2010 (limits and fits), ISO 2768-1 (general tolerances).

## Standard-part data (PartLookup)

- bd_warehouse 0.4.0 tables (github.com/gumyr/bd_warehouse), Apache-2.0, bundled unmodified in `data/parts` with LICENSE and NOTICE.
- ISO 15 boundary dimensions for common deep groove ball bearings (in `src/cad/standards.ts`).

## Everyday parts (everyday-parts)

- Raspberry Pi Ltd: mechanical drawings for Raspberry Pi 3 B, 4 B, 5 and Zero (product briefs).
- NEMA ICS 16: motion/position control motors (stepper frame sizes and mounting).
- VESA Flat Display Mounting Interface standard (FDMI): hole patterns.
- Fan dimensions: manufacturers' datasheets for 30–120 mm axial fans (common to Noctua, Sunon, Delta).
- Loads and safety factors are design assumptions, not standards: the skill says to state them.

## Open documentation (licences)

- build123d: Apache-2.0.
- CadQuery: Apache-2.0.
- OpenSCAD User Manual (Wikibooks): CC BY-SA 4.0.
- FreeCAD wiki: CC BY 3.0.
